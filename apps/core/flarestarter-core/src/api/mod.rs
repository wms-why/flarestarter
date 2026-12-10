//! The HTTP surface.
//!
//! Two families of routes, deliberately separated by a middleware layer:
//!
//! - **Public liveness** — `GET /healthz`, `GET /version`. Unsigned, because a
//!   tunnel/TLS check should not need the shared secret, and they expose nothing
//!   but the version, an uptime and whether `SELECT 1` answered.
//! - **Everything under `/api/v1`** — signed, always. The router attaches
//!   `auth::require_signature` to that subtree alone, so a new route is protected
//!   by construction rather than by remembering to add a layer.
//!
//! Request/response shapes are mirrored in `apps/web/src/features/rust/api.ts`; the Rust
//! structs are the source of truth.

use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use tower_http::{compression::CompressionLayer, timeout::TimeoutLayer, trace::TraceLayer};

use crate::{
    auth::signature::SignatureVerifier, config::Config, error::AppError, r2::R2Client, store::Store,
};

mod jobs;
mod objects;

pub use jobs::{
    create_job, get_job, job_stats, list_jobs, requeue_job, CreateJobRequest, EnqueueResponse,
    JobView, ListJobsResponse,
};
pub use objects::{
    delete_object, get_object, list_objects, put_object, ListObjectsResponse, ObjectMeta,
};

/// Shared, immutable-per-process state. Cloned into every handler as `Arc`.
pub struct AppState {
    pub store: Arc<Store>,
    pub config: Arc<Config>,
    pub verifier: Arc<SignatureVerifier>,
    /// `None` when `[r2]` is absent: the object routes then answer `501`.
    pub r2: Option<Arc<R2Client>>,
    /// Registered job kinds. Shared with the API so an unknown `kind` is refused
    /// at enqueue time instead of failing every attempt for an hour.
    pub registry: Arc<crate::worker::Registry>,
    pub started_at: DateTime<Utc>,
    pub max_body_bytes: usize,
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("r2", &self.r2.is_some())
            .field("registry", &self.registry)
            .field("started_at", &self.started_at)
            .field("max_body_bytes", &self.max_body_bytes)
            .finish_non_exhaustive()
    }
}

impl AppState {
    pub fn new(
        store: Arc<Store>,
        config: Arc<Config>,
        registry: Arc<crate::worker::Registry>,
    ) -> Self {
        let verifier = Arc::new(SignatureVerifier::new(
            config.hmac_secrets.clone(),
            config.max_clock_skew_seconds,
        ));
        let r2 = config.r2.clone().and_then(|cfg| {
            match R2Client::new(cfg) {
                Ok(client) => Some(Arc::new(client)),
                Err(err) => {
                    // A bad R2 config should not stop the queue from working.
                    tracing::error!(error = %err, "R2 client could not be initialised");
                    None
                }
            }
        });
        Self {
            store,
            max_body_bytes: config.max_body_bytes,
            config,
            verifier,
            r2,
            registry,
            started_at: Utc::now(),
        }
    }
}

/// Build the router. `state` is the same `Arc` `main` keeps for the worker loop.
pub fn router(state: Arc<AppState>) -> Router {
    let signed = Router::new()
        .route("/api/v1/jobs", get(list_jobs).post(create_job))
        .route("/api/v1/jobs/stats", get(job_stats))
        .route("/api/v1/jobs/{id}", get(get_job))
        .route("/api/v1/jobs/{id}/requeue", post(requeue_job))
        .route("/api/v1/objects", get(list_objects))
        .route(
            "/api/v1/objects/{*key}",
            put(put_object).get(get_object).delete(delete_object),
        )
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::auth::require_signature,
        ));

    let max_body = state.max_body_bytes;
    Router::new()
        .route("/healthz", get(healthz))
        .route("/version", get(version))
        .merge(signed)
        .layer(CompressionLayer::new())
        // A hung handler would otherwise hold a lease until it expires, so cap
        // it well below the lease window.
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            std::time::Duration::from_secs(30),
        ))
        .layer(TraceLayer::new_for_http())
        .layer(DefaultBodyLimit::max(max_body))
        .with_state(state)
}

/// `GET /healthz` body — part of the wire contract (`tests/wire_contract.rs`
/// pins its JSON shape), so it is public rather than module-private.
#[derive(Debug, Serialize)]
pub struct HealthBody {
    pub status: &'static str,
    pub version: &'static str,
    pub uptime_seconds: i64,
    /// `ok` when the database answered; `error` otherwise (HTTP 503).
    pub database: &'static str,
    /// False when `[r2]` is not configured — the object endpoints answer 501.
    pub object_store: bool,
    /// Handler kinds this instance accepts; an enqueue for anything else is 400.
    pub job_kinds: Vec<String>,
}

async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let database_ok = state.store.ping().await.is_ok();
    let body = HealthBody {
        status: if database_ok { "ok" } else { "degraded" },
        version: crate::VERSION,
        uptime_seconds: (Utc::now() - state.started_at).num_seconds().max(0),
        database: if database_ok { "ok" } else { "error" },
        object_store: state.r2.is_some(),
        job_kinds: state.registry.kinds(),
    };
    let status = if database_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body)).into_response()
}

/// `GET /version` body — public for the same reason as {@link HealthBody}.
#[derive(Debug, Serialize)]
pub struct VersionBody {
    pub version: &'static str,
}

async fn version() -> Json<VersionBody> {
    Json(VersionBody {
        version: crate::VERSION,
    })
}

/// Quote a string for a `LIKE … ESCAPE '\'` pattern.
pub(crate) fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Clamp a caller-supplied page size into a shape the API documents.
pub(crate) fn clamp_limit(raw: Option<i64>, default: i64, max: i64) -> i64 {
    raw.unwrap_or(default).clamp(1, max)
}

/// `?status=` -> a known status, or 400.
pub(crate) fn parse_status(raw: Option<&str>) -> Result<Option<crate::store::JobStatus>, AppError> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value) => crate::store::JobStatus::parse(value)
            .map(Some)
            .ok_or_else(|| AppError::InvalidRequest("unknown status filter".to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn like_patterns_escape_wildcards() {
        assert_eq!(escape_like("avatars/u1.png"), "avatars/u1.png");
        assert_eq!(escape_like("100%_off"), "100\\%\\_off");
        assert_eq!(escape_like("back\\slash"), "back\\\\slash");
    }

    #[test]
    fn limits_are_clamped_not_trusted() {
        assert_eq!(clamp_limit(None, 20, 100), 20);
        assert_eq!(clamp_limit(Some(0), 20, 100), 1);
        assert_eq!(clamp_limit(Some(-5), 20, 100), 1);
        assert_eq!(clamp_limit(Some(1_000), 20, 100), 100);
    }
}
