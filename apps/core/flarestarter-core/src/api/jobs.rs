//! `/api/v1/jobs` — enqueue, inspect, requeue.
//!
//! The API never runs a handler. It writes a row and returns; the consumer loop
//! (`worker.rs`) claims it. That split is what makes the enqueue cheap enough to
//! call from a Worker request and what makes retries survive a restart.
//!
//! Validation happens here, at the boundary, and nowhere else: a `kind` that
//! cannot name a registered handler is refused at enqueue time instead of
//! failing on every attempt for an hour, and the payload cap keeps one caller
//! from filling Turso.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    api::{clamp_limit, parse_status, AppState},
    error::AppError,
    store::{now_ts, Job},
};

/// Default attempt budget when the caller does not say otherwise.
const DEFAULT_MAX_ATTEMPTS: i64 = 5;
/// Hard ceiling, so a caller cannot pin a row in the queue indefinitely.
const MAX_ATTEMPTS_LIMIT: i64 = 20;
/// Largest serialised payload accepted, in bytes.
const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
/// Longest a job may be held back before it becomes claimable.
const MAX_DELAY_SECONDS: i64 = 86_400;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateJobRequest {
    /// Handler name registered in `worker::Registry`.
    pub kind: String,
    /// Opaque JSON, stored as text and handed back verbatim.
    #[serde(default)]
    pub payload: Option<Value>,
    /// Idempotency key: a repeat returns the first job with `duplicate: true`.
    #[serde(default)]
    pub reference: Option<String>,
    #[serde(default)]
    pub max_attempts: Option<i64>,
    /// Hold the job this long before it may run.
    #[serde(default)]
    pub delay_seconds: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct EnqueueResponse {
    pub job: Job,
    pub duplicate: bool,
}

/// A job plus its attempt log — what `GET /api/v1/jobs/{id}` returns.
#[derive(Debug, Serialize)]
pub struct JobView {
    #[serde(flatten)]
    pub job: Job,
    pub attempt_log: Vec<crate::store::AttemptRecord>,
}

#[derive(Debug, Deserialize)]
pub struct ListJobsQuery {
    pub status: Option<String>,
    pub limit: Option<i64>,
}

/// `POST /api/v1/jobs`
pub async fn create_job(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CreateJobRequest>,
) -> Result<(StatusCode, Json<EnqueueResponse>), AppError> {
    let kind = validate_kind(&body.kind)?;
    // Refuse an unroutable job here, not on every attempt: a typo in the Worker
    // should fail the request that made it.
    if !state.registry.knows(&kind) {
        return Err(AppError::InvalidRequest(format!(
            "no handler registered for kind {kind:?}; this instance accepts: {}",
            state.registry.kinds().join(", ")
        )));
    }
    let reference = validate_reference(body.reference.as_deref())?;
    let payload = validate_payload(body.payload)?;
    let max_attempts = body
        .max_attempts
        .unwrap_or(DEFAULT_MAX_ATTEMPTS)
        .clamp(1, MAX_ATTEMPTS_LIMIT);
    let delay_seconds = body.delay_seconds.unwrap_or(0).clamp(0, MAX_DELAY_SECONDS);

    let new = crate::store::NewJob {
        id: Uuid::now_v7().to_string(),
        kind,
        reference,
        payload,
        max_attempts,
        next_attempt_at: now_ts() + chrono::Duration::seconds(delay_seconds),
    };

    let (job, duplicate) = state.store.enqueue(&new).await?;
    let status = if duplicate {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(EnqueueResponse { job, duplicate })))
}

/// `GET /api/v1/jobs/{id}`
pub async fn get_job(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<JobView>, AppError> {
    let job = state
        .store
        .get(&id)
        .await?
        .ok_or_else(|| AppError::NotFound("job".to_string()))?;
    let attempt_log = state.store.attempts_for(&id).await?;
    Ok(Json(JobView { job, attempt_log }))
}

/// `GET /api/v1/jobs?status=&limit=`
pub async fn list_jobs(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListJobsQuery>,
) -> Result<Json<ListJobsResponse>, AppError> {
    let status = parse_status(query.status.as_deref())?;
    let limit = clamp_limit(query.limit, 20, 100);
    let jobs = state.store.list(status, limit).await?;
    Ok(Json(ListJobsResponse { jobs }))
}

#[derive(Debug, Serialize)]
pub struct ListJobsResponse {
    pub jobs: Vec<Job>,
}

/// `GET /api/v1/jobs/stats`
pub async fn job_stats(
    State(state): State<Arc<AppState>>,
) -> Result<Json<crate::store::QueueStats>, AppError> {
    Ok(Json(state.store.stats().await?))
}

/// `POST /api/v1/jobs/{id}/requeue`
///
/// Only a `failed` job can be requeued, and the attempt budget resets — that is
/// the point of a manual retry. A job in any other state is a `404` here on
/// purpose: `409 Conflict` would suggest retrying helps, when the caller should
/// look at the job instead.
pub async fn requeue_job(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<JobView>, AppError> {
    let job = state
        .store
        .requeue(&id)
        .await?
        .ok_or_else(|| AppError::NotFound("failed job".to_string()))?;
    let attempt_log = state.store.attempts_for(&id).await?;
    Ok(Json(JobView { job, attempt_log }))
}

fn validate_kind(raw: &str) -> Result<String, AppError> {
    let kind = raw.trim();
    if kind.is_empty() || kind.len() > 64 {
        return Err(AppError::InvalidRequest(
            "kind must be 1-64 characters".to_string(),
        ));
    }
    if !kind
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(AppError::InvalidRequest(
            "kind may only contain letters, digits, '-', '_' and '.'".to_string(),
        ));
    }
    Ok(kind.to_string())
}

fn validate_reference(raw: Option<&str>) -> Result<Option<String>, AppError> {
    let Some(reference) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if reference.len() > 128 {
        return Err(AppError::InvalidRequest(
            "reference must be at most 128 characters".to_string(),
        ));
    }
    if reference.chars().any(char::is_control) {
        return Err(AppError::InvalidRequest(
            "reference must not contain control characters".to_string(),
        ));
    }
    Ok(Some(reference.to_string()))
}

fn validate_payload(payload: Option<Value>) -> Result<Option<String>, AppError> {
    let Some(value) = payload else {
        return Ok(None);
    };
    // `serde_json::to_value` on the way in means the size we check is the size
    // we store; nothing is re-serialised later.
    let text = serde_json::to_string(&value)
        .map_err(|err| AppError::InvalidRequest(format!("payload is not JSON: {err}")))?;
    if text.len() > MAX_PAYLOAD_BYTES {
        return Err(AppError::PayloadTooLarge(format!(
            "payload must be at most {MAX_PAYLOAD_BYTES} bytes"
        )));
    }
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_are_narrow_by_design() {
        assert_eq!(validate_kind("noop").unwrap(), "noop");
        assert_eq!(validate_kind(" object.prune ").unwrap(), "object.prune");
        assert!(validate_kind("").is_err());
        assert!(validate_kind("two words").is_err());
        assert!(validate_kind("sneaky/../path").is_err());
        assert!(validate_kind(&"x".repeat(65)).is_err());
    }

    #[test]
    fn references_are_optional_but_bounded() {
        assert_eq!(validate_reference(None).unwrap(), None);
        assert_eq!(validate_reference(Some("   ")).unwrap(), None);
        assert_eq!(
            validate_reference(Some(" order-42 ")).unwrap().as_deref(),
            Some("order-42")
        );
        assert!(validate_reference(Some(&"x".repeat(129))).is_err());
        assert!(validate_reference(Some("a\nb")).is_err());
    }

    #[test]
    fn payloads_are_stored_at_the_size_checked() {
        let value = serde_json::json!({"n": 1});
        assert_eq!(
            validate_payload(Some(value)).unwrap().as_deref(),
            Some(r#"{"n":1}"#)
        );
        assert!(validate_payload(None).unwrap().is_none());

        let big = serde_json::json!({ "blob": "x".repeat(MAX_PAYLOAD_BYTES) });
        assert!(matches!(
            validate_payload(Some(big)),
            Err(AppError::PayloadTooLarge(_))
        ));
    }
}
