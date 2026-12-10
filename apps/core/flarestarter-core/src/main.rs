//! `flarestarter-core` daemon.
//!
//! ```text
//! flarestarter-core            serve the API + run the job consumer
//! flarestarter-core serve      same
//! flarestarter-core migrate    apply pending migrations and exit
//! flarestarter-core gen-secret print a new HMAC shared secret
//! flarestarter-core help
//! ```
//!
//! It binds loopback by default and is meant to stay there: `cloudflared` is the
//! only thing that should reach it, and the Worker reaches `cloudflared` through
//! a Workers VPC binding. A public listener would make the HMAC the only line of
//! defence, which is not what it is for.

use std::{path::PathBuf, sync::Arc};

use anyhow::{bail, Context, Result};
use flarestarter_core::{
    api::{self, AppState},
    config::Config,
    r2::install_rustls_ring,
    store::Store,
    worker::{Registry, Worker},
};
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

fn main() -> Result<()> {
    install_rustls_ring();

    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let config_path = take_config_flag(&mut args)?;
    match args.first().map(String::as_str) {
        None | Some("serve") => run(serve(config_path)),
        Some("migrate") => run(migrate(config_path)),
        Some("gen-secret") => gen_secret(),
        Some("help") | Some("-h") | Some("--help") => {
            print_help();
            Ok(())
        }
        Some(other) => bail!("unknown command {other:?}; run `flarestarter-core help`"),
    }
}

/// Pull `--config <path>` / `--config=<path>` out of the arguments.
///
/// Accepted before or after the subcommand, so `flarestarter-core migrate
/// --config /etc/...` reads the same file as `flarestarter-core --config
/// /etc/... migrate`.
fn take_config_flag(args: &mut Vec<String>) -> Result<Option<PathBuf>> {
    let mut path = None;
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].clone();
        if arg == "--config" {
            let value = args
                .get(index + 1)
                .with_context(|| "--config requires a path")?
                .clone();
            path = Some(PathBuf::from(value));
            args.drain(index..=index + 1);
            continue;
        }
        if let Some(value) = arg.strip_prefix("--config=") {
            path = Some(PathBuf::from(value));
            args.remove(index);
            continue;
        }
        index += 1;
    }
    Ok(path)
}

fn run<F>(future: F) -> Result<()>
where
    F: std::future::Future<Output = Result<()>>,
{
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot start the Tokio runtime")?
        .block_on(future)
}

async fn serve(config_path: Option<PathBuf>) -> Result<()> {
    let config = Arc::new(Config::load(config_path.as_deref())?);
    init_tracing(config.log_json);
    // After `init_tracing`, not inside `Config::load`: a `debug!` emitted before
    // the subscriber exists is dropped without a trace. Nothing secret is logged
    // — `Config`'s own `Debug` redacts the secrets, and this line reads flags.
    tracing::debug!(
        bind = %config.bind,
        worker_enabled = config.worker_enabled,
        r2 = config.r2.is_some(),
        log_json = config.log_json,
        "configuration loaded"
    );

    let store = Arc::new(
        Store::open(&config.database_url, &config.database_auth_token)
            .await
            .context("cannot open the queue database")?,
    );
    let applied = store.migrate().await.context("database migration failed")?;
    if applied.is_empty() {
        tracing::info!("database schema is current");
    } else {
        tracing::info!(applied = ?applied, "database migrations applied");
    }

    let registry = Arc::new(Registry::with_builtins());
    // A configured-but-broken `[r2]` stops the process here: booting without it
    // would answer 501 on every upload, which is indistinguishable from "this
    // deployment has no object store" and only shows up as a failed upload.
    let state = Arc::new(
        AppState::new(
            Arc::clone(&store),
            Arc::clone(&config),
            Arc::clone(&registry),
        )
        .context("cannot initialise the object store from [r2]")?,
    );
    if state.r2.is_none() {
        tracing::warn!(
            "no [r2] section: object routes answer 501 and only the job queue is usable"
        );
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let consumer = if config.worker_enabled {
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::clone(&registry),
            config.worker.clone(),
        ));
        Some(tokio::spawn(worker.run(shutdown_rx)))
    } else {
        tracing::warn!("worker.enabled = false: this instance serves HTTP but drains nothing");
        None
    };

    let listener = tokio::net::TcpListener::bind(config.bind)
        .await
        .with_context(|| format!("cannot bind {}", config.bind))?;
    tracing::info!(
        bind = %config.bind,
        version = flarestarter_core::VERSION,
        kinds = ?registry.kinds(),
        "flarestarter-core listening"
    );

    axum::serve(listener, api::router(Arc::clone(&state)))
        .with_graceful_shutdown({
            let shutdown_tx = shutdown_tx.clone();
            async move {
                await_shutdown().await;
                // Tell the consumer to stop claiming *now*, before the HTTP
                // drain: axum's drain can take as long as the slowest in-flight
                // request (up to the 30s router timeout), and every job claimed
                // in that window is work nobody is waiting for. The worker still
                // finishes what it already claimed.
                let _ = shutdown_tx.send(true);
            }
        })
        .await
        .context("the HTTP server failed")?;

    // Idempotent: the signal handler already sent it; this covers the path where
    // the server ends for another reason.
    let _ = shutdown_tx.send(true);
    if let Some(consumer) = consumer {
        let _ = consumer.await;
    }
    tracing::info!("shut down cleanly");
    Ok(())
}

async fn migrate(config_path: Option<PathBuf>) -> Result<()> {
    let config = Config::load(config_path.as_deref())?;
    init_tracing(config.log_json);
    tracing::debug!(bind = %config.bind, "configuration loaded");
    let store = Store::open(&config.database_url, &config.database_auth_token).await?;
    let applied = store.migrate().await?;
    if applied.is_empty() {
        println!("schema is current");
    } else {
        for name in applied {
            println!("applied {name}");
        }
    }
    Ok(())
}

/// Print a fresh 32-byte secret. `openssl rand -hex 32` produces the same shape;
/// this exists so the deployment docs never depend on `openssl` being installed.
fn gen_secret() -> Result<()> {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    println!("{}", hex::encode(bytes));
    Ok(())
}

/// Both SIGINT and SIGTERM, so `systemctl stop` and Ctrl-C take the same path.
async fn await_shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(err) => {
                tracing::warn!(error = %err, "cannot listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => tracing::info!("SIGINT received"),
        _ = terminate => tracing::info!("SIGTERM received"),
    }
}

fn init_tracing(json: bool) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    // `try_init` so a test harness (or a second call) does not panic.
    if json {
        let _ = builder.json().try_init();
    } else {
        let _ = builder.try_init();
    }
}

fn print_help() {
    println!(
        "flarestarter-core {version}

Usage:
  flarestarter-core                       serve the HTTP API and run the job consumer
  flarestarter-core serve                 same as above
  flarestarter-core migrate               apply pending migrations and exit
  flarestarter-core gen-secret            print a new HMAC shared secret
  flarestarter-core help

Configuration is read from config.<CORE_ENV>.toml — CORE_ENV defaults to dev,
the systemd unit sets production (an alias for prod); or pass --config <path>,
or CORE_CONFIG. Searched: ., flarestarter-core/, apps/core/flarestarter-core/,
/etc/flarestarter-core.
config.dev.example.toml is the committed template (every key, `[r2]` included);
copy it to config.dev.toml or config.prod.toml and fill in the values.",
        version = flarestarter_core::VERSION
    );
}
