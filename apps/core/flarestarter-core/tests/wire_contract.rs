//! The Rust half of the TS ↔ Rust wire-contract gate.
//!
//! `tests/fixtures/wire-contract.json` is the canonical JSON both sides agree on.
//! This test serialises the **real** response structs — not hand-built `json!`
//! literals — and asserts the result matches the fixture exactly. The TypeScript
//! half (`apps/web/src/features/rust/contract.node.test.ts`) validates the same
//! file against Zod schemas mirroring `api.ts`.
//!
//! Why both sides read one file: renaming a field here, or dropping `Option` on
//! one that used to be nullable, only breaks at runtime — the Worker ignores
//! unknown fields and a `null` reads as `undefined` — so the failure would show
//! up as an empty admin page rather than a red test. With the shared fixture the
//! second side fails immediately.
//!
//! Rule when editing the fixture: change both implementations in the same commit.

use axum::body::to_bytes;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use chrono::{DateTime, Utc};
use flarestarter_core::api::{
    EnqueueResponse, HealthBody, JobView, ListJobsResponse, ListObjectsResponse, ObjectMeta,
    VersionBody,
};
use flarestarter_core::error::AppError;
use flarestarter_core::store::{AttemptRecord, Job, JobStatus, QueueStats};
use flarestarter_core::VERSION;
use serde_json::{json, Value};

/// The shared fixture, parsed once per test.
fn fixture() -> Value {
    let raw = include_str!("fixtures/wire-contract.json");
    serde_json::from_str(raw).expect("fixtures/wire-contract.json must be valid JSON")
}

/// Fixture timestamps are RFC 3339; chrono round-trips them verbatim.
fn ts(raw: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(raw)
        .unwrap_or_else(|error| panic!("bad fixture timestamp {raw}: {error}"))
        .with_timezone(&Utc)
}

/// The canonical job every job-shaped payload in the fixture contains.
fn job() -> Job {
    Job {
        id: "job_01h8z9".to_string(),
        kind: "echo".to_string(),
        reference: Some("order-42".to_string()),
        status: JobStatus::Succeeded,
        attempts: 1,
        max_attempts: 5,
        payload: Some(json!({ "hello": "world", "n": 1 })),
        created_at: ts("2024-01-01T00:00:00Z"),
        updated_at: ts("2024-01-01T00:00:05Z"),
        next_attempt_at: ts("2024-01-01T00:00:00Z"),
        lease_expires_at: None,
        last_error: None,
        error_code: None,
        finished_at: Some(ts("2024-01-01T00:00:05Z")),
    }
}

fn object_meta() -> ObjectMeta {
    ObjectMeta {
        key: "avatars/u1.png".to_string(),
        content_type: "image/png".to_string(),
        size: 2048,
        sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".to_string(),
        created_at: ts("2024-01-01T00:00:00Z"),
        url: "https://cdn.example.com/avatars/u1.png".to_string(),
    }
}

/// Compare one real struct's JSON with one fixture entry.
#[track_caller]
fn assert_matches<T: serde::Serialize>(actual: &T, key: &str) {
    let expected = &fixture()[key];
    assert!(
        !expected.is_null(),
        "fixture is missing the \"{key}\" payload"
    );
    assert_eq!(
        serde_json::to_value(actual).expect("response structs are serialisable"),
        *expected,
        "Rust serialisation of \"{key}\" no longer matches tests/fixtures/wire-contract.json"
    );
}

#[test]
fn version_body() {
    assert_matches(&VersionBody { version: VERSION }, "version");
}

#[test]
fn health_ok_and_degraded() {
    let kinds = vec!["echo".to_string(), "noop".to_string()];

    assert_matches(
        &HealthBody {
            status: "ok",
            version: VERSION,
            uptime_seconds: 42,
            database: "ok",
            object_store: true,
            job_kinds: kinds.clone(),
        },
        "health_ok",
    );

    // The degraded body is what `/healthz` returns with HTTP 503; the Worker
    // classifies it as `storage_unavailable` instead of a protocol error, which
    // is why its shape has to be pinned too.
    assert_matches(
        &HealthBody {
            status: "degraded",
            version: VERSION,
            uptime_seconds: 42,
            database: "error",
            object_store: false,
            job_kinds: kinds,
        },
        "health_degraded",
    );
}

#[test]
fn job_shapes() {
    assert_matches(&job(), "job");

    assert_matches(
        &EnqueueResponse {
            job: job(),
            duplicate: false,
        },
        "enqueue_response",
    );

    assert_matches(
        &ListJobsResponse { jobs: vec![job()] },
        "list_jobs_response",
    );

    // `JobView` is `#[serde(flatten)]`-ed: the attempt log sits beside the job
    // fields, not under a `job` key. The Worker's `RustJobWithAttempts` depends
    // on that, and it used to be typed as `{ job: … }`.
    assert_matches(
        &JobView {
            job: job(),
            attempt_log: vec![AttemptRecord {
                id: "att_01h8z9".to_string(),
                job_id: "job_01h8z9".to_string(),
                attempt: 1,
                started_at: ts("2024-01-01T00:00:01Z"),
                finished_at: ts("2024-01-01T00:00:05Z"),
                outcome: "succeeded".to_string(),
                detail: None,
            }],
        },
        "job_view",
    );
}

#[test]
fn queue_stats() {
    assert_matches(
        &QueueStats {
            pending: 3,
            sending: 1,
            succeeded: 12,
            failed: 2,
        },
        "queue_stats",
    );
}

#[test]
fn object_shapes() {
    assert_matches(&object_meta(), "object_meta");
    assert_matches(
        &ListObjectsResponse {
            objects: vec![object_meta()],
        },
        "list_objects_response",
    );
}

#[tokio::test]
async fn error_envelope_and_status() {
    let error = AppError::NotImplemented("object store is not configured".to_string());
    let response = error.into_response();
    assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED);

    let bytes = to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("error bodies are small");
    let body: Value = serde_json::from_slice(&bytes).expect("the envelope is JSON");
    assert_eq!(
        body,
        fixture()["error_envelope"],
        "the error envelope shape changed; the Worker parses {{ error: {{ code, message }} }}"
    );
}

/// The two `5xx` messages are part of the wire contract even though the fixture
/// only pins the `501` envelope: the Worker retries on the `code`, and an
/// operator greps the `message`. They are fixed strings precisely so that a
/// libSQL/Turso URL or token can never appear in one.
#[tokio::test]
async fn server_error_messages_are_fixed_strings() {
    async fn message_of(error: AppError) -> String {
        let bytes = to_bytes(error.into_response().into_body(), 64 * 1024)
            .await
            .expect("error bodies are small");
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        body["error"]["message"]
            .as_str()
            .expect("the envelope always carries a message")
            .to_string()
    }

    assert_eq!(
        message_of(AppError::Database(
            "libsql://token@host.turso.io: connection refused".to_string()
        ))
        .await,
        "storage backend unavailable"
    );
    assert_eq!(
        message_of(AppError::Internal(
            "R2 GetObject failed with HTTP 500".to_string()
        ))
        .await,
        "internal server error"
    );
}

/// Every code the API can put on the wire, straight from `AppError::code()`.
///
/// The fixture is the list the Worker is allowed to branch on, so a new variant
/// has to be added in three places — here, the fixture, and
/// `RustCoreErrorCode`/`KNOWN_CODES` in `apps/web/src/features/rust/errors.ts`.
#[test]
fn error_codes_are_exactly_the_ones_the_worker_knows() {
    let mut codes = vec![
        AppError::InvalidRequest(String::new()).code(),
        AppError::Unauthorized.code(),
        AppError::NotFound(String::new()).code(),
        AppError::Conflict(String::new()).code(),
        AppError::PayloadTooLarge(String::new()).code(),
        AppError::NotImplemented(String::new()).code(),
        AppError::Database(String::new()).code(),
        AppError::Internal(String::new()).code(),
    ];
    codes.sort_unstable();

    let expected: Vec<String> = fixture()["error_codes"]
        .as_array()
        .expect("error_codes is an array")
        .iter()
        .map(|value| value.as_str().expect("codes are strings").to_string())
        .collect();

    assert_eq!(
        codes, expected,
        "AppError gained/lost a variant: update tests/fixtures/wire-contract.json and \
         apps/web/src/features/rust/errors.ts together"
    );
}
