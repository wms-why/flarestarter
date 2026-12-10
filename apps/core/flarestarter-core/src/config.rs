//! Configuration: one file per environment — `config.dev.toml`, `config.prod.toml`.
//!
//! `CORE_ENV`, `CORE_CONFIG` and `RUST_LOG` are the only environment variables
//! this process reads. Everything else — the shared secrets, the Turso URL and
//! token, the R2 credentials — lives in that file with `0600`/`0640`
//! permissions, because a secret that is also an environment variable ends up in
//! `systemctl show` and in every crash dump.
//!
//! Splitting by environment rather than by flag is what keeps a dev run from
//! reaching production Turso: `CORE_ENV=dev` (the default) reads
//! `config.dev.toml`, a systemd unit sets `CORE_ENV=production` and gets
//! `config.prod.toml`, and the two files never share a name, a secret or a
//! database. Pass `--config <path>` (or `CORE_CONFIG`) to override both.
//!
//! Unknown keys are a startup error (`deny_unknown_fields`): a typo in
//! `hmac_secrets` that is silently ignored would leave the API accepting traffic
//! with the *other* secret, which is worse than refusing to boot. Every bound is
//! validated here, once, instead of at the first request that trips it.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{bail, Context, Result};
use serde::Deserialize;

use crate::r2::R2Config;

/// Environment used when `CORE_ENV` is absent. The default is the safe one: a
/// bare `cargo run` on a developer machine must never pick up production.
const DEFAULT_ENV: &str = "dev";

/// Directory searched for `config.<env>.toml` when `--config` / `CORE_CONFIG`
/// is absent, in order: the working directory first, then the places the crate is
/// actually run from, then the deployed location.
///
/// Several entries because the same binary is started from four different
/// directories, and a config that is "not found" from one of them is a bug that
/// looks like a missing file:
///
/// - `.` — `cargo run` inside `apps/core/flarestarter-core` (cwd = the crate);
/// - `flarestarter-core` — `pnpm dev:core`, which pnpm runs with cwd = `apps/core`;
/// - `apps/core/flarestarter-core` — `cargo run --manifest-path …` from the repo root;
/// - `/etc/flarestarter-core` — the systemd deployment (see `deploy/README.md`).
const SEARCH_DIRS: &[&str] = &[
    ".",
    "flarestarter-core",
    "apps/core/flarestarter-core",
    "/etc/flarestarter-core",
];

/// Pre-split layout, still accepted so an existing deployment keeps booting
/// after an upgrade. Deprecated in favour of the env-keyed names.
const LEGACY_NAMES: &[&str] = &["config.toml"];

/// Shortest shared secret accepted. 32 characters of `openssl rand -hex 32`
/// output is 128 bits of entropy; anything shorter is a mistake, not a choice.
const MIN_SECRET_CHARS: usize = 32;

/// The default body cap for object uploads: 10 MiB, matching the Worker's own
/// request limit so the same file succeeds or fails on both sides.
const DEFAULT_MAX_BODY_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug)]
pub struct Config {
    pub bind: SocketAddr,
    /// Every secret that may sign a request, as raw UTF-8 bytes. More than one
    /// entry is a rotation window: add the new secret, deploy the Worker with
    /// it, then drop the old one.
    pub hmac_secrets: Vec<Vec<u8>>,
    pub max_clock_skew_seconds: i64,
    pub max_body_bytes: usize,
    pub database_url: String,
    pub database_auth_token: String,
    pub r2: Option<R2Config>,
    pub worker: WorkerSettings,
    /// Run the consumer loop. `worker.enabled = false` leaves a pure HTTP
    /// instance (useful while debugging an API question without draining jobs).
    pub worker_enabled: bool,
    pub log_json: bool,
}

#[derive(Debug, Clone)]
pub struct WorkerSettings {
    /// Claim at most this many jobs per poll.
    pub batch_size: i64,
    /// How many of a claimed batch run at the same time.
    pub concurrency: usize,
    /// Sleep this long when a poll comes back empty.
    pub poll_interval: Duration,
    /// How long a claimed job stays invisible to other consumers.
    pub lease: Duration,
    pub backoff_base: Duration,
    pub backoff_max: Duration,
}

impl Default for WorkerSettings {
    fn default() -> Self {
        Self {
            batch_size: 10,
            concurrency: 4,
            poll_interval: Duration::from_millis(500),
            lease: Duration::from_secs(60),
            backoff_base: Duration::from_secs(5),
            backoff_max: Duration::from_secs(600),
        }
    }
}

// ---------------------------------------------------------------------------
// Raw (deserialised) shape
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    /// JSON logs for a systemd/journald host; plain text is friendlier locally.
    #[serde(default)]
    log_json: bool,
    http: Http,
    turso: Turso,
    #[serde(default)]
    r2: Option<R2Section>,
    #[serde(default)]
    worker: Worker,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Http {
    bind: String,
    hmac_secrets: Vec<String>,
    #[serde(default = "default_skew")]
    max_clock_skew_seconds: i64,
    #[serde(default = "default_max_body")]
    max_body_bytes: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Turso {
    /// `libsql://…`, `https://…` for Turso Cloud, or `file:./data/core.db` /
    /// `:memory:` for a local database.
    url: String,
    #[serde(default)]
    auth_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct R2Section {
    endpoint: String,
    bucket: String,
    access_key_id: String,
    secret_access_key: String,
    #[serde(default = "default_r2_region")]
    region: String,
    /// Where objects are served from once uploaded. Empty means "nowhere
    /// public": the API's own `GET /api/v1/objects/{key}` is the only reader.
    #[serde(default)]
    public_base_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Worker {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default = "default_batch_size")]
    batch_size: i64,
    #[serde(default = "default_concurrency")]
    concurrency: usize,
    #[serde(default = "default_poll_interval_ms")]
    poll_interval_ms: u64,
    #[serde(default = "default_lease_seconds")]
    lease_seconds: u64,
    #[serde(default = "default_backoff_base_ms")]
    backoff_base_ms: u64,
    #[serde(default = "default_backoff_max_ms")]
    backoff_max_ms: u64,
}

impl Default for Worker {
    fn default() -> Self {
        let d = WorkerSettings::default();
        Self {
            enabled: true,
            batch_size: d.batch_size,
            concurrency: d.concurrency,
            poll_interval_ms: d.poll_interval.as_millis() as u64,
            lease_seconds: d.lease.as_secs(),
            backoff_base_ms: d.backoff_base.as_millis() as u64,
            backoff_max_ms: d.backoff_max.as_millis() as u64,
        }
    }
}

fn default_skew() -> i64 {
    crate::auth::signature::MAX_CLOCK_SKEW_SECONDS
}
fn default_max_body() -> usize {
    DEFAULT_MAX_BODY_BYTES
}
fn default_r2_region() -> String {
    "auto".to_string()
}
fn default_true() -> bool {
    true
}
fn default_batch_size() -> i64 {
    WorkerSettings::default().batch_size
}
fn default_concurrency() -> usize {
    WorkerSettings::default().concurrency
}
fn default_poll_interval_ms() -> u64 {
    WorkerSettings::default().poll_interval.as_millis() as u64
}
fn default_lease_seconds() -> u64 {
    WorkerSettings::default().lease.as_secs()
}
fn default_backoff_base_ms() -> u64 {
    WorkerSettings::default().backoff_base.as_millis() as u64
}
fn default_backoff_max_ms() -> u64 {
    WorkerSettings::default().backoff_max.as_millis() as u64
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

impl Config {
    /// Load from `explicit`, else `CORE_CONFIG`, else `config.<CORE_ENV>.toml`.
    pub fn load(explicit: Option<&Path>) -> Result<Self> {
        let path = resolve_path(explicit)?;
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("cannot read config file {}", path.display()))?;
        let raw: RawConfig = toml::from_str(&text)
            .with_context(|| format!("cannot parse config file {}", path.display()))?;
        tracing::debug!(path = %path.display(), "configuration loaded");
        Self::from_raw(raw)
    }

    fn from_raw(raw: RawConfig) -> Result<Self> {
        let bind: SocketAddr = raw
            .http
            .bind
            .parse()
            .with_context(|| format!("http.bind is not a socket address: {}", raw.http.bind))?;

        if raw.http.hmac_secrets.is_empty() {
            bail!("http.hmac_secrets is empty: the API would accept nothing");
        }
        let mut hmac_secrets = Vec::with_capacity(raw.http.hmac_secrets.len());
        for (index, secret) in raw.http.hmac_secrets.iter().enumerate() {
            let trimmed = secret.trim();
            if trimmed.chars().count() < MIN_SECRET_CHARS {
                bail!(
                    "http.hmac_secrets[{index}] is shorter than {MIN_SECRET_CHARS} characters; \
                     generate one with `flarestarter-core gen-secret`"
                );
            }
            hmac_secrets.push(trimmed.as_bytes().to_vec());
        }

        if !(1..=86_400).contains(&raw.http.max_clock_skew_seconds) {
            bail!("http.max_clock_skew_seconds must be between 1 and 86400");
        }
        if raw.http.max_body_bytes == 0 {
            bail!("http.max_body_bytes must be positive");
        }
        if raw.turso.url.trim().is_empty() {
            bail!("turso.url is empty");
        }

        let r2 = match raw.r2 {
            None => None,
            Some(section) => {
                for (name, value) in [
                    ("endpoint", &section.endpoint),
                    ("bucket", &section.bucket),
                    ("access_key_id", &section.access_key_id),
                    ("secret_access_key", &section.secret_access_key),
                ] {
                    if value.trim().is_empty() {
                        bail!("[r2] {name} is empty: fill the whole section or drop it");
                    }
                }
                Some(R2Config {
                    endpoint: section.endpoint.trim().to_string(),
                    bucket: section.bucket.trim().to_string(),
                    access_key_id: section.access_key_id.trim().to_string(),
                    secret_access_key: section.secret_access_key.trim().to_string(),
                    region: section.region.trim().to_string(),
                    public_base_url: section.public_base_url.trim().to_string(),
                    request_timeout: Duration::from_secs(30),
                })
            }
        };

        if raw.worker.batch_size < 1 {
            bail!("worker.batch_size must be at least 1");
        }
        if raw.worker.concurrency < 1 {
            bail!("worker.concurrency must be at least 1");
        }
        if raw.worker.lease_seconds < 1 {
            bail!("worker.lease_seconds must be at least 1");
        }

        let worker = WorkerSettings {
            batch_size: raw.worker.batch_size,
            concurrency: raw.worker.concurrency,
            poll_interval: Duration::from_millis(raw.worker.poll_interval_ms.max(10)),
            lease: Duration::from_secs(raw.worker.lease_seconds),
            backoff_base: Duration::from_millis(raw.worker.backoff_base_ms.max(1)),
            backoff_max: Duration::from_millis(raw.worker.backoff_max_ms.max(1)),
        };

        Ok(Self {
            bind,
            hmac_secrets,
            max_clock_skew_seconds: raw.http.max_clock_skew_seconds,
            max_body_bytes: raw.http.max_body_bytes,
            database_url: raw.turso.url.trim().to_string(),
            database_auth_token: raw.turso.auth_token.trim().to_string(),
            r2,
            worker,
            worker_enabled: raw.worker.enabled,
            log_json: raw.log_json,
        })
    }
}

fn resolve_path(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(path) = explicit {
        return Ok(path.to_path_buf());
    }
    if let Ok(from_env) = std::env::var("CORE_CONFIG") {
        if !from_env.trim().is_empty() {
            return Ok(PathBuf::from(from_env));
        }
    }

    let environment = environment_name(std::env::var("CORE_ENV").ok().as_deref())?;
    let candidates = candidate_paths(&environment);
    for candidate in &candidates {
        if Path::new(candidate).is_file() {
            return Ok(PathBuf::from(candidate));
        }
    }

    // Point at the committed template (`config.dev.example.toml`): it documents
    // every key, `[r2]` included, so any environment — `dev` or `production` —
    // starts as a copy of it with different values.
    bail!(
        "no config file found for CORE_ENV={environment}: pass --config <path>, set \
         CORE_CONFIG, or create one of {}\n\
         `cp config.dev.example.toml config.{environment}.toml` is the shortest start.",
        candidates.join(", ")
    )
}

/// The `CORE_ENV` value, validated and normalised.
///
/// The name becomes part of a filename, so it may not be a path: `..` or a `/`
/// would let an environment variable pick a different directory than intended.
/// Anything outside `[A-Za-z0-9_-]` is refused rather than sanitised, because
/// silently rewriting `CORE_ENV=prod/../dev` to something else is how a dev
/// process ends up on a production database.
///
/// `production` is the one accepted alias: it is how a systemd unit spells the
/// environment (`Environment=CORE_ENV=production`) and how operators think about
/// it, while the file on disk is `config.prod.toml`. Both must land on the same
/// file — otherwise the documented unit starts and immediately fails with "no
/// config file found for CORE_ENV=production".
fn environment_name(raw: Option<&str>) -> Result<String> {
    let name = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_ENV);
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!("CORE_ENV must match [A-Za-z0-9_-]+ (got {name:?}); it is part of a filename");
    }
    Ok(match name {
        "production" => "prod".to_string(),
        other => other.to_string(),
    })
}

/// Files to try for an environment, in order. `dev` is spelled out as
/// `config.dev.toml` — no shorthand, so `ls config.*.toml` lists every
/// environment there is.
fn candidate_paths(environment: &str) -> Vec<String> {
    let mut paths: Vec<String> = SEARCH_DIRS
        .iter()
        .map(|dir| format!("{dir}/config.{environment}.toml"))
        .collect();
    paths.extend(
        SEARCH_DIRS
            .iter()
            .flat_map(|dir| LEGACY_NAMES.iter().map(move |name| format!("{dir}/{name}"))),
    );
    paths
}

impl Config {
    /// A fully-formed config with no I/O, for tests that need the real router
    /// but not a real `config.toml`.
    ///
    /// Public because the integration tests in `tests/` are a separate crate and
    /// cannot touch private fields; it is not part of the runtime surface.
    #[doc(hidden)]
    pub fn for_tests(hmac_secrets: Vec<Vec<u8>>, database_url: String) -> Self {
        Self {
            bind: "127.0.0.1:0".parse().expect("loopback is a socket address"),
            hmac_secrets,
            max_clock_skew_seconds: crate::auth::signature::MAX_CLOCK_SKEW_SECONDS,
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            database_url,
            database_auth_token: String::new(),
            r2: None,
            worker: WorkerSettings::default(),
            worker_enabled: false,
            log_json: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(toml_text: &str) -> Result<Config> {
        let parsed: RawConfig = toml::from_str(toml_text)?;
        Config::from_raw(parsed)
    }

    const MINIMAL: &str = r#"
        [http]
        bind = "127.0.0.1:8080"
        hmac_secrets = ["0123456789abcdef0123456789abcdef"]

        [turso]
        url = "file:./data/core.db"
    "#;

    #[test]
    fn a_minimal_file_is_enough() {
        let config = raw(MINIMAL).unwrap();
        assert_eq!(config.bind.port(), 8080);
        assert_eq!(config.max_clock_skew_seconds, 300);
        assert!(config.r2.is_none());
        assert_eq!(config.worker.batch_size, 10);
    }

    /// A typo must not be silently ignored — an ignored `hmac_secret` (singular)
    /// would leave the service booting with no usable secret at all.
    #[test]
    fn unknown_keys_are_rejected() {
        let err = raw(&MINIMAL.replace("hmac_secrets", "hmac_secret")).unwrap_err();
        assert!(format!("{err}").contains("hmac_secret"), "{err}");
    }

    #[test]
    fn a_short_secret_is_a_config_error() {
        let err = raw(&MINIMAL.replace("0123456789abcdef0123456789abcdef", "short")).unwrap_err();
        assert!(format!("{err}").contains("shorter than"), "{err}");
    }

    #[test]
    fn a_half_filled_r2_section_is_rejected() {
        let err = raw(&format!(
            "{MINIMAL}\n[r2]\nendpoint = \"https://example.r2.cloudflarestorage.com\"\n"
        ))
        .unwrap_err();
        assert!(format!("{err}").contains("bucket"), "{err}");
    }

    #[test]
    fn the_default_environment_is_dev() {
        assert_eq!(environment_name(None).unwrap(), "dev");
        assert_eq!(environment_name(Some("  ")).unwrap(), "dev");
        assert_eq!(environment_name(Some(" prod ")).unwrap(), "prod");
    }

    /// The systemd unit sets `CORE_ENV=production`; the file is
    /// `config.prod.toml`. Both spellings must resolve to the same file, which is
    /// what `candidate_paths` reads.
    #[test]
    fn production_is_an_alias_for_prod() {
        assert_eq!(environment_name(Some("production")).unwrap(), "prod");
        let candidates = candidate_paths(&environment_name(Some("production")).unwrap());
        assert_eq!(candidates[0], "./config.prod.toml");
        assert!(candidates.iter().all(|path| !path.contains("production")));
    }

    /// Running from the repo root, from `apps/core` (pnpm) or from the crate must
    /// all find the same file — the documented `pnpm dev:core` used to look in
    /// `apps/core/config.dev.toml` and fail.
    #[test]
    fn every_documented_working_directory_is_searched() {
        let candidates = candidate_paths("dev");
        for expected in [
            "./config.dev.toml",
            "flarestarter-core/config.dev.toml",
            "apps/core/flarestarter-core/config.dev.toml",
            "/etc/flarestarter-core/config.dev.toml",
        ] {
            assert!(
                candidates.iter().any(|path| path == expected),
                "{expected} missing from {candidates:?}"
            );
        }
    }

    /// `CORE_ENV` is pasted into a filename, so a separator has to be refused —
    /// a sanitising rewrite is what would let `prod/../dev` resolve elsewhere.
    #[test]
    fn an_environment_with_a_separator_is_rejected() {
        for bad in ["prod/../../dev", "..", "prod\\dev", "a b"] {
            let err = environment_name(Some(bad)).unwrap_err();
            assert!(format!("{err}").contains("CORE_ENV"), "{bad}: {err}");
        }
    }

    #[test]
    fn candidates_are_env_first_then_legacy() {
        let paths = candidate_paths("prod");
        assert_eq!(paths[0], "./config.prod.toml");
        assert!(paths
            .iter()
            .any(|path| path == "/etc/flarestarter-core/config.prod.toml"));
        // Legacy last: the env-keyed file always wins when both exist.
        let legacy: Vec<&String> = paths
            .iter()
            .filter(|path| path.ends_with("/config.toml"))
            .collect();
        assert_eq!(legacy.len(), SEARCH_DIRS.len());
        assert_eq!(paths.last().unwrap(), *legacy.last().unwrap());
        assert!(!paths.iter().any(|path| path.contains("config.toml.toml")));
    }

    #[test]
    fn a_full_r2_section_round_trips() {
        let config = raw(&format!(
            "{MINIMAL}\n[r2]\nendpoint = \"https://example.r2.cloudflarestorage.com\"\n\
             bucket = \"b\"\naccess_key_id = \"k\"\nsecret_access_key = \"s\"\n"
        ))
        .unwrap();
        let r2 = config.r2.unwrap();
        assert_eq!(r2.bucket, "b");
        // R2 ignores the region but SigV4 still has to name one.
        assert_eq!(r2.region, "auto");
    }
}
