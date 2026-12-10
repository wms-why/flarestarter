//! The R2 client against a real local S3/R2 stub over a real TCP socket.
//!
//! No mocking of `http`, `hyper` or the signer: the stub is an `axum` server on
//! `127.0.0.1:0` that reads the actual request — it checks the SigV4 headers the
//! client sent (`Authorization: AWS4-HMAC-SHA256 …`, `x-amz-date`,
//! `x-amz-content-sha256`) and recomputes the body hash itself. A signer that
//! drifts, a header that gets dropped, or a body that is silently re-encoded
//! fails here instead of in production, where R2 answers with an opaque 403.
//!
//! The last test drives the *signed* core router end to end (HMAC in, SigV4 out,
//! `nosniff` on the download), which is the combination nobody exercises by
//! calling `R2Client` directly.

use std::{
    collections::HashMap,
    convert::Infallible,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use axum::{
    body::{Body, Bytes},
    extract::State,
    http::{HeaderMap, Method, Request, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use flarestarter_core::{
    api::{router, AppState},
    auth::{body_sha256_hex, canonical_request_string},
    config::Config,
    r2::{R2Client, R2Config},
    store::Store,
    worker::Registry,
};
use hmac::{Hmac, Mac};
use http_body::Frame;
use sha2::{Digest, Sha256};
use tower::ServiceExt;

const ACCESS_KEY: &str = "AKIDEXAMPLE";
const SECRET_KEY: &str = "test-secret-access-key";
const BUCKET: &str = "test-bucket";
const HMAC_SECRET: &str = "0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------
// The stub: a tiny path-style S3 over real HTTP
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    authorization: Option<String>,
    amz_date: Option<String>,
    amz_content_sha256: Option<String>,
    /// Recomputed by the stub from the bytes it actually received, so it can
    /// compare against what the client claimed.
    body_sha256: String,
}

#[derive(Debug, Default)]
struct StubState {
    objects: Mutex<HashMap<String, Bytes>>,
    seen: Mutex<Vec<Seen>>,
}

#[derive(Debug, Clone, Default)]
struct Stub(Arc<StubState>);

impl Stub {
    fn seen(&self) -> Vec<Seen> {
        self.0.seen.lock().unwrap().clone()
    }

    fn last(&self) -> Seen {
        self.seen().pop().expect("the stub received a request")
    }

    fn put(&self, key: &str, body: Bytes) {
        self.0.objects.lock().unwrap().insert(key.to_string(), body);
    }
}

/// Start the stub on an ephemeral loopback port; returns its base URL.
async fn start_stub(stub: Stub) -> String {
    let app = Router::new()
        .fallback(any(handle))
        .with_state(stub)
        // Real bodies, no per-route limit: the stub has to hand back a body
        // larger than the client's cap on purpose.
        .layer(axum::extract::DefaultBodyLimit::disable());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn header_of(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

async fn handle(
    State(stub): State<Stub>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    stub.0.seen.lock().unwrap().push(Seen {
        method: method.to_string(),
        path: uri.path().to_string(),
        authorization: header_of(&headers, "authorization"),
        amz_date: header_of(&headers, "x-amz-date"),
        amz_content_sha256: header_of(&headers, "x-amz-content-sha256"),
        body_sha256: hex::encode(Sha256::digest(&body)),
    });

    let path = uri.path().trim_start_matches('/');
    let (bucket, key) = match path.split_once('/') {
        Some((bucket, key)) => (bucket, key),
        None => (path, ""),
    };
    if bucket != BUCKET {
        return xml_error(StatusCode::NOT_FOUND, "NoSuchBucket");
    }

    match method {
        Method::PUT => {
            stub.put(key, body);
            (StatusCode::OK, [("etag", "\"stub-etag\"")], Body::empty()).into_response()
        }
        Method::DELETE => {
            stub.0.objects.lock().unwrap().remove(key);
            StatusCode::NO_CONTENT.into_response()
        }
        Method::GET if key.is_empty() => {
            let prefix = query_param(uri.query().unwrap_or(""), "prefix").unwrap_or_default();
            let xml = list_xml(&stub, &prefix);
            (
                StatusCode::OK,
                [("content-type", "application/xml")],
                Body::from(xml),
            )
                .into_response()
        }
        Method::GET if key.starts_with("denied/") => {
            xml_error(StatusCode::FORBIDDEN, "AccessDenied")
        }
        Method::GET if key.starts_with("huge/") => {
            // No `Content-Length` at all (chunked): the client's cap can only
            // hold if it bounds the *body*, not just the header.
            let chunk = Bytes::from(vec![b'h'; 64 * 1024]);
            let chunks = (0..32).map(|_| chunk.clone()).collect::<Vec<_>>();
            (StatusCode::OK, Body::new(Chunked::new(chunks))).into_response()
        }
        Method::GET if key.starts_with("big/") => {
            // An honest, oversized `Content-Length`.
            let bytes = Bytes::from(vec![b'b'; 2 * 1024 * 1024]);
            (StatusCode::OK, Body::from(bytes)).into_response()
        }
        Method::GET => match stub.0.objects.lock().unwrap().get(key) {
            Some(body) => (
                StatusCode::OK,
                [("content-type", "application/octet-stream")],
                Body::from(body.clone()),
            )
                .into_response(),
            None => xml_error(StatusCode::NOT_FOUND, "NoSuchKey"),
        },
        _ => xml_error(StatusCode::METHOD_NOT_ALLOWED, "MethodNotAllowed"),
    }
}

fn xml_error(status: StatusCode, code: &str) -> Response {
    (
        status,
        [("content-type", "application/xml")],
        Body::from(format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code></Error>"
        )),
    )
        .into_response()
}

fn list_xml(stub: &Stub, prefix: &str) -> String {
    let mut entries: Vec<(String, usize)> = stub
        .0
        .objects
        .lock()
        .unwrap()
        .iter()
        .filter(|(key, _)| key.starts_with(prefix))
        .map(|(key, body)| (key.clone(), body.len()))
        .collect();
    entries.sort();
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>false</IsTruncated>",
    );
    for (key, size) in entries {
        xml.push_str(&format!(
            "<Contents><Key>{}</Key><Size>{size}</Size></Contents>",
            key.replace('&', "&amp;").replace('<', "&lt;")
        ));
    }
    xml.push_str("</ListBucketResult>");
    xml
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name).then(|| percent_decode(value))
    })
}

/// The client signs the query as sent, so `prefix` arrives percent-encoded the
/// same way S3 expects it (`avatars%2F`).
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// A response body with no known length, so axum has to chunk it.
struct Chunked {
    chunks: std::vec::IntoIter<Bytes>,
}

impl Chunked {
    fn new(chunks: Vec<Bytes>) -> Self {
        Self {
            chunks: chunks.into_iter(),
        }
    }
}

impl http_body::Body for Chunked {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        Poll::Ready(self.chunks.next().map(|chunk| Ok(Frame::data(chunk))))
    }
}

fn client(endpoint: &str) -> R2Client {
    R2Client::new(R2Config {
        endpoint: endpoint.to_string(),
        bucket: BUCKET.to_string(),
        access_key_id: ACCESS_KEY.to_string(),
        secret_access_key: SECRET_KEY.to_string(),
        region: "auto".to_string(),
        public_base_url: String::new(),
        request_timeout: Duration::from_secs(10),
    })
    .expect("the R2 client cannot fail to construct")
}

// ---------------------------------------------------------------------------
// SigV4 assertions
// ---------------------------------------------------------------------------

/// Every request the stub sees must be a real SigV4 request: the right shape of
/// `Authorization`, a timestamp in `x-amz-date`, and a payload hash that matches
/// the bytes on the wire.
#[track_caller]
fn assert_sigv4(seen: &Seen) {
    let authorization = seen.authorization.as_deref().unwrap_or_else(|| {
        panic!(
            "{} {} carried no Authorization header",
            seen.method, seen.path
        )
    });
    assert!(
        authorization.starts_with("AWS4-HMAC-SHA256 Credential="),
        "not a SigV4 Authorization header: {authorization}"
    );
    assert!(
        authorization.contains(&format!("Credential={ACCESS_KEY}/")),
        "the access key id is missing: {authorization}"
    );
    assert!(
        authorization.contains("/auto/s3/aws4_request"),
        "the credential scope is wrong: {authorization}"
    );
    assert!(
        authorization.contains("SignedHeaders=") && authorization.contains("Signature="),
        "the authorization is incomplete: {authorization}"
    );
    // The two headers the signature covers, and the only two the stub needs.
    assert!(
        authorization.contains("x-amz-content-sha256") && authorization.contains("x-amz-date"),
        "SignedHeaders must cover the payload hash and the date: {authorization}"
    );

    let amz_date = seen
        .amz_date
        .as_deref()
        .expect("x-amz-date is part of the signed headers");
    assert_eq!(amz_date.len(), 16, "x-amz-date must be 20260101T000000Z");
    assert!(
        amz_date.ends_with('Z') && amz_date.contains('T'),
        "{amz_date}"
    );

    let claimed = seen
        .amz_content_sha256
        .as_deref()
        .expect("x-amz-content-sha256 is part of the signed headers");
    assert_eq!(
        claimed, seen.body_sha256,
        "the payload hash does not match the bytes the stub received"
    );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn put_get_list_and_delete_round_trip_over_real_http() {
    let stub = Stub::default();
    let endpoint = start_stub(stub.clone()).await;
    let client = client(&endpoint);

    // PUT
    client
        .put_object(
            "avatars/u1.png",
            Bytes::from_static(b"\x89PNG\r\n\x1a\n"),
            "image/png",
            Some("inline"),
        )
        .await
        .unwrap();
    let seen = stub.last();
    assert_eq!(seen.method, "PUT");
    assert_eq!(seen.path, format!("/{BUCKET}/avatars/u1.png"));
    assert_sigv4(&seen);
    assert_eq!(
        stub.0.objects.lock().unwrap()["avatars/u1.png"],
        Bytes::from_static(b"\x89PNG\r\n\x1a\n")
    );

    // GET
    let body = client.get_object("avatars/u1.png").await.unwrap();
    assert_eq!(body.as_deref(), Some(b"\x89PNG\r\n\x1a\n".as_slice()));
    assert_sigv4(&stub.last());

    // A missing key is `None`, not an error: the API turns that into a 404.
    assert!(client
        .get_object("avatars/missing.png")
        .await
        .unwrap()
        .is_none());
    let seen = stub.last();
    assert_eq!(seen.method, "GET");
    assert_sigv4(&seen);

    // Another key that must not appear in the prefix listing.
    client
        .put_object("other/x.txt", Bytes::from_static(b"x"), "text/plain", None)
        .await
        .unwrap();

    // LIST (real XML on the wire, parsed by hand on the client side)
    let listed = client.list_objects("avatars/", 100).await.unwrap();
    assert_eq!(
        listed,
        vec![flarestarter_core::r2::ObjectEntry {
            key: "avatars/u1.png".to_string(),
            size: 8,
        }]
    );
    let seen = stub.last();
    assert_eq!(seen.method, "GET");
    assert_eq!(seen.path, format!("/{BUCKET}"));
    assert_sigv4(&seen);

    // DELETE, then the key is gone — and deleting it again is still a success.
    client.delete_object("avatars/u1.png").await.unwrap();
    assert_sigv4(&stub.last());
    assert!(client.get_object("avatars/u1.png").await.unwrap().is_none());
    client.delete_object("avatars/u1.png").await.unwrap();
}

#[tokio::test]
async fn a_full_list_page_bigger_than_the_error_cap_is_read_whole() {
    // 500 entries with ~100-character keys is a little over 64 KiB of XML once
    // wrapped in `<Contents>`: an ordinary page, far below the 1,000 keys
    // `max_keys` allows, and exactly the shape a 64 KiB body cap (the one sized
    // for S3 *error* documents) silently turns into an error.
    let stub = Stub::default();
    let endpoint = start_stub(stub.clone()).await;
    let client = client(&endpoint);

    let mut expected = Vec::new();
    for index in 0..500 {
        let key = format!("many/{:04}-{}.bin", index, "x".repeat(80));
        stub.put(&key, Bytes::from_static(b"1"));
        expected.push(key);
    }
    let serialized: usize = expected
        .iter()
        .map(|key| format!("<Contents><Key>{key}</Key><Size>1</Size></Contents>").len())
        .sum();
    assert!(
        serialized > 64 * 1024,
        "the fixture must exceed the old 64 KiB cap to prove anything: {serialized} bytes"
    );

    let listed = client.list_objects("many/", 1000).await.unwrap();
    assert_eq!(listed.len(), expected.len());
    let mut keys: Vec<String> = listed.into_iter().map(|entry| entry.key).collect();
    keys.sort();
    expected.sort();
    assert_eq!(keys, expected);
}

#[tokio::test]
async fn an_oversized_object_is_refused_instead_of_being_buffered() {
    let stub = Stub::default();
    let endpoint = start_stub(stub.clone()).await;
    let client = client(&endpoint).with_max_object_bytes(1024);
    assert_eq!(client.max_object_bytes(), 1024);

    // Declared length: refused before the body is read.
    let err = client.get_object("big/object").await.unwrap_err();
    let message = err.to_string();
    assert!(
        message.contains("1024"),
        "the cap must be named in the error: {message}"
    );

    // No declared length (chunked): only the bounded collection can save us, and
    // the whole 2 MiB would have been allocated without it.
    let err = client.get_object("huge/object").await.unwrap_err();
    assert!(
        err.to_string().contains("1024") || err.to_string().contains("exceeds"),
        "{err}"
    );
    // The stub did send both, so the client really did refuse the bytes.
    assert!(
        stub.seen()
            .iter()
            .filter(|seen| seen.method == "GET")
            .count()
            >= 2
    );

    // A body under the cap still works, so the cap is not just "always error".
    stub.put("small/object", Bytes::from_static(b"ok"));
    assert_eq!(
        client.get_object("small/object").await.unwrap().as_deref(),
        Some(b"ok".as_slice())
    );
}

#[tokio::test]
async fn an_s3_error_is_reported_without_echoing_the_document() {
    let stub = Stub::default();
    let endpoint = start_stub(stub.clone()).await;
    let client = client(&endpoint);

    let err = client.get_object("denied/secret.txt").await.unwrap_err();
    let message = err.to_string();
    // The S3 error *code* is useful (it tells an operator "credentials" from
    // "missing key"); the document is not, and neither is the key.
    assert!(
        message.contains("GetObject") && message.contains("AccessDenied"),
        "{message}"
    );
    assert!(
        !message.contains("<?xml"),
        "the error echoed the body: {message}"
    );
    assert!(
        !message.contains("secret.txt"),
        "the error echoed the key: {message}"
    );
}

// ---------------------------------------------------------------------------
// The signed core router, end to end
// ---------------------------------------------------------------------------

fn signed_request(
    method: &str,
    path: &str,
    body: &[u8],
    timestamp: i64,
    request_id: &str,
) -> Request<Body> {
    let canonical = canonical_request_string(
        method,
        path,
        "",
        &timestamp.to_string(),
        request_id,
        &body_sha256_hex(body),
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(HMAC_SECRET.as_bytes()).unwrap();
    mac.update(canonical.as_bytes());
    let signature = format!("v1={}", hex::encode(mac.finalize().into_bytes()));
    Request::builder()
        .method(method)
        .uri(path)
        .header("x-signature", signature)
        .header("x-timestamp", timestamp.to_string())
        .header("x-request-id", request_id)
        .header("content-type", "image/png")
        .body(Body::from(body.to_vec()))
        .unwrap()
}

#[tokio::test]
async fn the_signed_object_route_round_trips_through_r2() {
    let stub = Stub::default();
    let endpoint = start_stub(stub.clone()).await;

    let dir = tempfile::TempDir::new().unwrap();
    let mut config = Config::for_tests(
        vec![HMAC_SECRET.as_bytes().to_vec()],
        format!("file:{}", dir.path().join("objects.db").display()),
    );
    config.r2 = Some(R2Config {
        endpoint: endpoint.clone(),
        bucket: BUCKET.to_string(),
        access_key_id: ACCESS_KEY.to_string(),
        secret_access_key: SECRET_KEY.to_string(),
        region: "auto".to_string(),
        public_base_url: String::new(),
        request_timeout: Duration::from_secs(10),
    });
    let config = Arc::new(config);
    let store = Arc::new(
        Store::open(&config.database_url, &config.database_auth_token)
            .await
            .unwrap(),
    );
    store.migrate().await.unwrap();
    let state = Arc::new(
        AppState::new(store, config, Arc::new(Registry::with_builtins()))
            .expect("a complete [r2] section must initialise"),
    );
    assert!(state.r2.is_some(), "the object routes would answer 501");

    let app = router(state);
    let timestamp = chrono::Utc::now().timestamp();
    let request_id = || hex::encode([7u8; 16]);

    let body = b"\x89PNG\r\n\x1a\n payload";
    let created = app
        .clone()
        .oneshot(signed_request(
            "PUT",
            "/api/v1/objects/avatars/u2.png",
            body,
            timestamp,
            &request_id(),
        ))
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let created_text = text(created).await;
    assert!(
        created_text.contains("\"key\":\"avatars/u2.png\""),
        "{created_text}"
    );
    // The upload really went to R2 through SigV4, not just into the index.
    assert_sigv4(&stub.last());

    let mut get = signed_request(
        "GET",
        "/api/v1/objects/avatars/u2.png",
        b"",
        timestamp,
        &hex::encode([8u8; 16]),
    );
    get.headers_mut().remove("content-type");
    let downloaded = app.clone().oneshot(get).await.unwrap();
    assert_eq!(downloaded.status(), StatusCode::OK);
    assert_eq!(
        downloaded
            .headers()
            .get("x-content-type-options")
            .and_then(|value| value.to_str().ok()),
        Some("nosniff"),
        "a downloaded object must not be sniffed into an executable type"
    );
    assert_eq!(
        downloaded
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("image/png")
    );
    // Binary, not text: a `from_utf8_lossy` round trip would hide a body that
    // was re-encoded on the way through.
    let downloaded_body = axum::body::to_bytes(downloaded.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    assert_eq!(downloaded_body.as_ref(), body.as_slice());
    assert_sigv4(&stub.last());

    // DELETE drops the bytes and the index row, so a second GET is a 404.
    let mut delete = signed_request(
        "DELETE",
        "/api/v1/objects/avatars/u2.png",
        b"",
        timestamp,
        &hex::encode([9u8; 16]),
    );
    delete.headers_mut().remove("content-type");
    let deleted = app.clone().oneshot(delete).await.unwrap();
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    assert_sigv4(&stub.last());

    let mut missing = signed_request(
        "GET",
        "/api/v1/objects/avatars/u2.png",
        b"",
        timestamp,
        &hex::encode([10u8; 16]),
    );
    missing.headers_mut().remove("content-type");
    let missing = app.oneshot(missing).await.unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_broken_r2_section_stops_app_state_construction() {
    let dir = tempfile::TempDir::new().unwrap();
    let mut config = Config::for_tests(
        vec![HMAC_SECRET.as_bytes().to_vec()],
        format!("file:{}", dir.path().join("broken.db").display()),
    );
    config.r2 = Some(R2Config {
        endpoint: "ftp://example.com".to_string(),
        bucket: BUCKET.to_string(),
        access_key_id: ACCESS_KEY.to_string(),
        secret_access_key: SECRET_KEY.to_string(),
        region: "auto".to_string(),
        public_base_url: String::new(),
        request_timeout: Duration::from_secs(10),
    });
    let config = Arc::new(config);
    let store = Arc::new(
        Store::open(&config.database_url, &config.database_auth_token)
            .await
            .unwrap(),
    );
    store.migrate().await.unwrap();

    // Absent `[r2]` is a supported deployment...
    let mut without_r2 = Config::for_tests(
        vec![HMAC_SECRET.as_bytes().to_vec()],
        format!("file:{}", dir.path().join("none.db").display()),
    );
    without_r2.r2 = None;
    without_r2.database_url = config.database_url.clone();
    let state = AppState::new(
        Arc::clone(&store),
        Arc::new(without_r2),
        Arc::new(Registry::with_builtins()),
    )
    .expect("no [r2] is not an error");
    assert!(state.r2.is_none(), "the object routes would not answer 501");

    // ...a present-but-broken one is not: it must fail loudly at startup.
    let err = AppState::new(store, config, Arc::new(Registry::with_builtins()))
        .expect_err("a malformed [r2] endpoint must not degrade to 501");
    assert!(err.to_string().contains("r2.endpoint"), "{err}");
}

async fn text(response: Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    String::from_utf8_lossy(&bytes).to_string()
}
