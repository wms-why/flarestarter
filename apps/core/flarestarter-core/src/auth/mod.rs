//! Request authentication: one middleware, one credential kind.
//!
//! Every `/api/v1/*` request must carry a valid HMAC signature (see
//! `signature.rs`). There is no bearer token and no second scheme: the Worker is
//! the only intended caller, it has the secret, and a second accepted credential
//! would double the surface for no gain.
//!
//! The middleware checks the credential headers **first** and buffers the body
//! **second**, because the signature covers `sha256(body)`. The order matters:
//! header shape, clock window and request-id format are all decidable without the
//! body, so an unauthenticated caller is refused before this process allocates up
//! to `http.max_body_bytes` (10 MiB by default) on its behalf. Only a request
//! whose headers passed gets its body buffered — under the same cap, since a
//! signature that cannot be verified without buffering must not be buffered
//! without a limit — and only a request whose HMAC matched enters the replay
//! cache.

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Request, State},
    middleware::Next,
    response::Response,
};
use chrono::Utc;

use crate::{api::AppState, error::AppError};

pub mod signature;

pub use signature::{
    body_sha256_hex, canonical_request_string, SignatureHeaders, SignatureVerifier, VerifyError,
};

/// Header names, spelled once.
pub const SIGNATURE_HEADER: &str = "x-signature";
pub const TIMESTAMP_HEADER: &str = "x-timestamp";
pub const REQUEST_ID_HEADER: &str = "x-request-id";

/// Verify the signature, then hand the (rebuilt) request to the handler.
pub async fn require_signature(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Result<Response, AppError> {
    let (parts, body) = request.into_parts();

    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|value| value.to_str().ok())
    };

    let uri = parts.uri.clone();
    let now = Utc::now();

    // 1. Headers only — no body has been read yet. Missing, malformed or stale
    //    credentials are refused here, so a 10 MiB body behind them is never
    //    buffered.
    let parsed = match state.verifier.verify_headers(
        SignatureHeaders {
            signature: header(SIGNATURE_HEADER),
            timestamp: header(TIMESTAMP_HEADER),
            request_id: header(REQUEST_ID_HEADER),
        },
        now,
    ) {
        Ok(parsed) => parsed,
        Err(reason) => return reject(&reason, &parts.method, uri.path()),
    };

    // 2. A declared length over the cap is refused without reading a byte.
    if let Some(declared) = parts
        .headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
    {
        if declared > state.max_body_bytes as u64 {
            return Err(AppError::PayloadTooLarge(
                "request body exceeds http.max_body_bytes".to_string(),
            ));
        }
    }

    let bytes = axum::body::to_bytes(body, state.max_body_bytes)
        .await
        .map_err(|_| {
            AppError::PayloadTooLarge("request body exceeds http.max_body_bytes".to_string())
        })?;

    // 3. The HMAC, then the replay cache. A request that fails either check is
    //    the same opaque 401 as a missing header.
    if let Err(reason) = state.verifier.verify_body(
        parsed,
        parts.method.as_str(),
        uri.path(),
        uri.query().unwrap_or(""),
        &bytes,
        now,
    ) {
        return reject(&reason, &parts.method, uri.path());
    }

    let request = Request::from_parts(parts, Body::from(bytes));
    Ok(next.run(request).await)
}

/// The caller gets one opaque 401; the operator gets the reason. Logging is safe:
/// no header value, no secret and no body is included.
fn reject(
    reason: &VerifyError,
    method: &axum::http::Method,
    path: &str,
) -> Result<Response, AppError> {
    tracing::warn!(
        reason = %reason,
        method = %method,
        path = %path,
        "rejected a request with an invalid signature"
    );
    Err(AppError::Unauthorized)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_names_are_lowercase_for_the_wire() {
        // HTTP/2 lowercases them anyway; asserting here keeps the client and the
        // server from drifting apart on a case-sensitive lookup.
        for name in [SIGNATURE_HEADER, TIMESTAMP_HEADER, REQUEST_ID_HEADER] {
            assert_eq!(name, name.to_ascii_lowercase());
        }
    }
}
