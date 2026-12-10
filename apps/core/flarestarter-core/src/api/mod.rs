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
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{Request, StatusCode},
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
    /// Build the shared state. Fails when `[r2]` is configured but unusable.
    ///
    /// The distinction matters and is the whole point of the `Option`: an
    /// *absent* `[r2]` is a supported deployment (object routes answer 501, the
    /// queue works), while a *present but broken* `[r2]` is a configuration bug
    /// that used to be logged once and then silently downgraded to `None` —
    /// which looks exactly like "no R2 configured" from the outside, so the
    /// first symptom was an upload failing in production with 501.
    pub fn new(
        store: Arc<Store>,
        config: Arc<Config>,
        registry: Arc<crate::worker::Registry>,
    ) -> Result<Self, crate::error::Error> {
        let verifier = Arc::new(SignatureVerifier::new(
            config.hmac_secrets.clone(),
            config.max_clock_skew_seconds,
        ));
        let r2 = match config.r2.clone() {
            None => None,
            Some(cfg) => Some(Arc::new(
                R2Client::new(cfg)?.with_max_object_bytes(config.max_body_bytes),
            )),
        };
        Ok(Self {
            store,
            max_body_bytes: config.max_body_bytes,
            config,
            verifier,
            r2,
            registry,
            started_at: Utc::now(),
        })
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
        // The span carries the caller's request id (the same id the Worker logs
        // and signs), never a credential: no `x-signature`, no `authorization`,
        // and the value is sanitised and length-capped first so a caller cannot
        // inject log lines through it.
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &Request<Body>| {
                let request_id = request
                    .headers()
                    .get(crate::auth::REQUEST_ID_HEADER)
                    .and_then(|value| value.to_str().ok())
                    .map(sanitize_request_id)
                    .unwrap_or_else(|| "-".to_string());
                tracing::info_span!(
                    "http",
                    method = %request.method(),
                    path = %request.uri().path(),
                    request_id = %request_id,
                )
            }),
        )
        .layer(DefaultBodyLimit::max(max_body))
        .with_state(state)
}

/// A request id as it may appear in a span: `[A-Za-z0-9_-]`, at most 64 chars.
///
/// The header is caller-controlled, and a span field ends up in the log line, so
/// a value containing newlines or spaces could forge log entries. Anything
/// outside the allow-list is replaced rather than stripped, so a forged value
/// stays visible as `-` instead of quietly looking like a different id.
pub(crate) fn sanitize_request_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "-".to_string()
    } else {
        cleaned
    }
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

    /// The request id goes into a span, which goes into a log line. A value with
    /// a newline in it must not be able to forge one.
    #[test]
    fn request_ids_are_sanitised_and_length_capped() {
        assert_eq!(
            sanitize_request_id("00112233445566778899aabbccddeeff"),
            "00112233445566778899aabbccddeeff"
        );
        assert_eq!(sanitize_request_id("  abc-123_XYZ  "), "abc-123_XYZ");
        assert_eq!(sanitize_request_id(""), "-");
        assert_eq!(sanitize_request_id("  "), "-");
        // Injection attempts stay on one line and inside the allow-list.
        assert_eq!(sanitize_request_id("a\nb=evil"), "a-b-evil");
        assert!(!sanitize_request_id("a\r\nb=c").contains('\n'));
        assert_eq!(sanitize_request_id(&"z".repeat(200)).len(), 64);
    }
}
