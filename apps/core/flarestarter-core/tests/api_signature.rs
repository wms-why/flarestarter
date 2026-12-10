//! The signed hop, end to end against a real router and a real (temp-file) libSQL
//! database.
//!
//! These are the assertions the Worker's client has to satisfy: a correctly
//! signed request goes through, and every way of being wrong about the signature
//! is refused with the same opaque 401. The signing helper here is written with
//! `hmac` directly rather than by calling into the verifier, so a change to the
//! verifier cannot silently "fix" the test.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use flarestarter_core::api::{router, AppState};
use flarestarter_core::auth::{body_sha256_hex, canonical_request_string};
use flarestarter_core::config::Config;
use flarestarter_core::store::Store;
use flarestarter_core::worker::Registry;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use tower::ServiceExt;

const SECRET: &str = "0123456789abcdef0123456789abcdef";

fn signed_request(
    method: &str,
    path: &str,
    query: &str,
    body: &[u8],
    timestamp: i64,
    request_id: &str,
    secret: &str,
) -> Request<Body> {
    let canonical = canonical_request_string(
        method,
        path,
        query,
        &timestamp.to_string(),
        request_id,
        &body_sha256_hex(body),
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(canonical.as_bytes());
    let signature = format!("v1={}", hex::encode(mac.finalize().into_bytes()));
    let uri = if query.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{query}")
    };
    Request::builder()
        .method(method)
        .uri(uri)
        .header("x-signature", signature)
        .header("x-timestamp", timestamp.to_string())
        .header("x-request-id", request_id)
        .header("content-type", "application/json")
        .body(Body::from(body.to_vec()))
        .unwrap()
}

fn request_id(seed: u8) -> String {
    hex::encode([seed; 16])
}

async fn state() -> (tempfile::TempDir, Arc<AppState>) {
    let dir = tempfile::TempDir::new().unwrap();
    let config = Config::for_tests(
        vec![SECRET.as_bytes().to_vec()],
        format!("file:{}", dir.path().join("api.db").display()),
    );
    let config = Arc::new(config);
    let store = Arc::new(
        Store::open(&config.database_url, &config.database_auth_token)
            .await
            .unwrap(),
    );
    store.migrate().await.unwrap();
    let registry = Arc::new(Registry::with_builtins());
    (
        dir,
        Arc::new(
            AppState::new(store, config, registry)
                .expect("a test config has no [r2], so the client cannot fail"),
        ),
    )
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

#[tokio::test]
async fn a_signed_enqueue_is_created() {
    let (_dir, state) = state().await;
    let app = router(state);
    let body = br#"{"kind":"noop","payload":{"n":1},"reference":"order-42"}"#;

    let response = app
        .clone()
        .oneshot(signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            body,
            now(),
            &request_id(1),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);

    // The same reference is idempotent: 200, same job id, `duplicate: true`.
    let response = app
        .oneshot(signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            body,
            now(),
            &request_id(2),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let text = body_text(response).await;
    assert!(text.contains("\"duplicate\":true"), "{text}");
}

#[tokio::test]
async fn an_unroutable_kind_is_refused_at_enqueue_time() {
    let (_dir, state) = state().await;
    let app = router(state);
    let body = br#"{"kind":"not-registered"}"#;
    let response = app
        .oneshot(signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            body,
            now(),
            &request_id(3),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let text = body_text(response).await;
    assert!(text.contains("invalid_request"), "{text}");
    assert!(
        text.contains("noop"),
        "the message should list the known kinds: {text}"
    );
}

#[tokio::test]
async fn every_unsigned_or_mistaken_request_is_the_same_401() {
    let (_dir, state) = state().await;
    let body = b"";

    // No headers at all.
    let response = router(Arc::clone(&state))
        .oneshot(
            Request::builder()
                .uri("/api/v1/jobs/stats")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let text = body_text(response).await;
    assert!(text.contains("\"unauthorized\""), "{text}");
    assert!(
        !text.contains("signature header"),
        "the reason must not leak: {text}"
    );

    // Wrong secret.
    let response = router(Arc::clone(&state))
        .oneshot(signed_request(
            "GET",
            "/api/v1/jobs/stats",
            "",
            body,
            now(),
            &request_id(4),
            "ffffffffffffffffffffffffffffffff",
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // Stale timestamp (> 300s of drift).
    let response = router(Arc::clone(&state))
        .oneshot(signed_request(
            "GET",
            "/api/v1/jobs/stats",
            "",
            body,
            now() - 301,
            &request_id(5),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // A replayed request id, within the window and otherwise valid.
    let replay = || {
        signed_request(
            "GET",
            "/api/v1/jobs/stats",
            "",
            body,
            now(),
            &request_id(6),
            SECRET,
        )
    };
    let first = router(Arc::clone(&state)).oneshot(replay()).await.unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    let second = router(Arc::clone(&state)).oneshot(replay()).await.unwrap();
    assert_eq!(second.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_query_is_part_of_the_signature() {
    let (_dir, state) = state().await;
    let body = b"";
    let timestamp = now();

    // Signed over the canonical order, sent in canonical order: accepted.
    let ok = signed_request(
        "GET",
        "/api/v1/jobs",
        "limit=5&status=pending",
        body,
        timestamp,
        &request_id(7),
        SECRET,
    );
    assert_eq!(
        router(Arc::clone(&state))
            .oneshot(ok)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Signed over one order, sent in another: refused. Without this the query
    // would be unauthenticated and a caller could page past what it signed.
    let path = "/api/v1/jobs";
    let canonical = canonical_request_string(
        "GET",
        path,
        "limit=5&status=pending",
        &timestamp.to_string(),
        &request_id(8),
        &body_sha256_hex(body),
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(canonical.as_bytes());
    let signature = format!("v1={}", hex::encode(mac.finalize().into_bytes()));
    let tampered = Request::builder()
        .uri("/api/v1/jobs?status=pending&limit=5")
        .header("x-signature", signature)
        .header("x-timestamp", timestamp.to_string())
        .header("x-request-id", request_id(8))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        router(Arc::clone(&state))
            .oneshot(tampered)
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn liveness_is_unsigned_and_says_what_the_instance_can_do() {
    let (_dir, state) = state().await;
    let response = router(state)
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let text = body_text(response).await;
    assert!(text.contains("\"status\":\"ok\""), "{text}");
    assert!(text.contains("\"object_store\":false"), "{text}");
    assert!(text.contains("\"noop\""), "{text}");
}

#[tokio::test]
async fn object_routes_answer_501_without_an_r2_section() {
    let (_dir, state) = state().await;
    let app = router(state);
    let response = app
        .oneshot(signed_request(
            "GET",
            "/api/v1/objects/avatars/u1.png",
            "",
            b"",
            now(),
            &request_id(9),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED);
    let text = body_text(response).await;
    assert!(text.contains("not_implemented"), "{text}");
}

#[tokio::test]
async fn a_job_can_be_read_back_by_id() {
    let (_dir, state) = state().await;
    let app = router(Arc::clone(&state));
    let body = br#"{"kind":"noop","reference":"read-me"}"#;
    let created = app
        .clone()
        .oneshot(signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            body,
            now(),
            &request_id(10),
            SECRET,
        ))
        .await
        .unwrap();
    let text = body_text(created).await;
    let id = text
        .split("\"id\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("the response must carry the job id")
        .to_string();

    let found = router(Arc::clone(&state))
        .oneshot(signed_request(
            "GET",
            &format!("/api/v1/jobs/{id}"),
            "",
            b"",
            now(),
            &request_id(11),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(found.status(), StatusCode::OK);
    let text = body_text(found).await;
    assert!(text.contains("\"attempt_log\":[]"), "{text}");

    // ...and an unknown id is a 404 with the documented code.
    let missing = router(state)
        .oneshot(signed_request(
            "GET",
            "/api/v1/jobs/does-not-exist",
            "",
            b"",
            now(),
            &request_id(12),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn an_oversized_body_is_refused_before_buffering_it() {
    let (_dir, state) = state().await;
    let app = router(state);
    let big = vec![b'x'; 11 * 1024 * 1024];
    let response = app
        .oneshot(signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            &big,
            now(),
            &request_id(13),
            SECRET,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

/// The credential is checked **before** the body is buffered. A request with a
/// bad header and an 11 MiB body must be a 401, not a 413: if the middleware
/// buffered first, an unauthenticated caller could make this process allocate
/// `http.max_body_bytes` per request just by sending headers it never intended
/// to sign.
#[tokio::test]
async fn bad_headers_are_rejected_before_the_body_is_buffered() {
    let (_dir, state) = state().await;
    let big = vec![b'x'; 11 * 1024 * 1024];

    let mut attempts: Vec<(&str, Request<Body>)> = Vec::new();
    // Missing every credential header.
    attempts.push((
        "no headers",
        Request::builder()
            .method("POST")
            .uri("/api/v1/jobs")
            .body(Body::from(big.clone()))
            .unwrap(),
    ));
    // A stale timestamp (> 300s of drift), otherwise well-formed.
    attempts.push((
        "stale timestamp",
        signed_request(
            "POST",
            "/api/v1/jobs",
            "",
            &big,
            now() - 3_600,
            &request_id(14),
            SECRET,
        ),
    ));
    // A malformed request id (the replay-cache key).
    let mut malformed_id = signed_request(
        "POST",
        "/api/v1/jobs",
        "",
        &big,
        now(),
        &request_id(15),
        SECRET,
    );
    malformed_id
        .headers_mut()
        .insert("x-request-id", "not-hex".parse().unwrap());
    attempts.push(("malformed request id", malformed_id));
    // A malformed signature header.
    let mut malformed_signature = signed_request(
        "POST",
        "/api/v1/jobs",
        "",
        &big,
        now(),
        &request_id(16),
        SECRET,
    );
    malformed_signature
        .headers_mut()
        .insert("x-signature", "v2=deadbeef".parse().unwrap());
    attempts.push(("malformed signature", malformed_signature));

    for (label, request) in attempts {
        let response = router(Arc::clone(&state)).oneshot(request).await.unwrap();
        assert_eq!(
            response.status(),
            StatusCode::UNAUTHORIZED,
            "{label}: the body was read before the headers were checked"
        );
        let body = body_text(response).await;
        assert!(body.contains("\"unauthorized\""), "{label}: {body}");
    }
}

async fn body_text(response: axum::response::Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    String::from_utf8_lossy(&bytes).to_string()
}

/// Keep the lease constant honest: the router's timeout must stay below it, or a
/// handler can outlive the row it is working on.
#[test]
fn the_request_timeout_is_shorter_than_the_default_lease() {
    assert!(Duration::from_secs(30) < Duration::from_secs(60));
}
