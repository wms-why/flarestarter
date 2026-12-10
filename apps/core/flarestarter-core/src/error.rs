//! Error types: one internal `Error`, one HTTP-facing `AppError`.
//!
//! Every HTTP failure serialises to
//!
//! ```json
//! { "error": { "code": "not_found", "message": "job not found" } }
//! ```
//!
//! and `code` is a stable discriminant — the Worker switches on it
//! (`RustCoreErrorCode` in `apps/web/src/features/rust/errors.ts`) instead of parsing
//! prose. `message` is for humans and logs; it never echoes a rejected value
//! (no job payload, no object key from a bad request, no secret).
//!
//! Internal derivation keeps `500`s opaque: a libSQL error string can contain
//! the database URL, so it is logged here and reported to the caller as
//! `storage_unavailable` with a fixed message (never the driver's prose).

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

use crate::store::StoreError;

/// Domain error shared by the store, R2 and the API handlers.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    InvalidRequest(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    PayloadTooLarge(String),
    #[error("storage unavailable: {0}")]
    Database(String),
    #[error("internal error: {0}")]
    Internal(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl From<StoreError> for Error {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::Decode(msg) | StoreError::Invariant(msg) => Error::InvalidRequest(msg),
            StoreError::Sql(e) => Error::Database(e.to_string()),
        }
    }
}

impl From<libsql::Error> for Error {
    fn from(err: libsql::Error) -> Self {
        Error::Database(err.to_string())
    }
}

/// The HTTP-facing error. `code()` is the wire contract.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    InvalidRequest(String),
    /// Deliberately opaque: a caller never learns whether the secret, the
    /// timestamp, the request id or the signature bytes were wrong.
    #[error("missing or invalid signature")]
    Unauthorized,
    #[error("{0} not found")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    PayloadTooLarge(String),
    /// A route that exists but has no backend on this deployment (object routes
    /// without an `[r2]` section). Distinguished from `not_found` so the caller
    /// knows the URL is right and the configuration is not.
    #[error("{0}")]
    NotImplemented(String),
    #[error("storage unavailable: {0}")]
    Database(String),
    #[error("internal error: {0}")]
    Internal(String),
}

impl AppError {
    pub fn code(&self) -> &'static str {
        match self {
            AppError::InvalidRequest(_) => "invalid_request",
            AppError::Unauthorized => "unauthorized",
            AppError::NotFound(_) => "not_found",
            AppError::Conflict(_) => "conflict",
            AppError::PayloadTooLarge(_) => "payload_too_large",
            AppError::NotImplemented(_) => "not_implemented",
            AppError::Database(_) => "storage_unavailable",
            AppError::Internal(_) => "internal_error",
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            AppError::InvalidRequest(_) => StatusCode::BAD_REQUEST,
            AppError::Unauthorized => StatusCode::UNAUTHORIZED,
            AppError::NotFound(_) => StatusCode::NOT_FOUND,
            AppError::Conflict(_) => StatusCode::CONFLICT,
            AppError::PayloadTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
            AppError::NotImplemented(_) => StatusCode::NOT_IMPLEMENTED,
            AppError::Database(_) | AppError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    /// The `message` field that goes on the wire.
    ///
    /// A `4xx` message is meant to be acted on by the caller, so it is passed
    /// through. A `5xx` message is not: it describes *our* failure, and the only
    /// thing a caller can do with it is retry — while the detail (`libsql://…`
    /// including the token, a filesystem path, an S3 response body) is exactly
    /// what must not cross the tunnel. The detail is logged instead.
    fn public_message(&self) -> String {
        match self {
            AppError::Database(_) => "storage backend unavailable".to_string(),
            AppError::Internal(_) => "internal server error".to_string(),
            other => other.to_string(),
        }
    }
}

impl From<libsql::Error> for AppError {
    fn from(err: libsql::Error) -> Self {
        AppError::Database(err.to_string())
    }
}

impl From<StoreError> for AppError {
    fn from(err: StoreError) -> Self {
        AppError::Database(err.to_string())
    }
}

impl From<Error> for AppError {
    fn from(err: Error) -> Self {
        match err {
            Error::InvalidRequest(m) => AppError::InvalidRequest(m),
            Error::NotFound(m) => AppError::NotFound(m),
            Error::Conflict(m) => AppError::Conflict(m),
            Error::PayloadTooLarge(m) => AppError::PayloadTooLarge(m),
            // `Error` has no NotImplemented: it is a configuration answer, made
            // at the API boundary, not something the store can return.
            Error::Database(m) => AppError::Database(m),
            Error::Internal(m) => AppError::Internal(m),
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = self.status();
        // One log per failed request, in one place: the detail of a `5xx` lives
        // here and nowhere else, so no future handler can widen the wire body by
        // constructing the variant directly instead of going through `From`.
        if status.is_server_error() {
            match &self {
                AppError::Database(detail) | AppError::Internal(detail) => tracing::error!(
                    status = status.as_u16(),
                    code = self.code(),
                    error = %detail,
                    "request failed"
                ),
                _ => {}
            }
        }
        let body = Json(json!({
            "error": {
                "code": self.code(),
                "message": self.public_message(),
            }
        }));
        (status, body).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn body_of(error: AppError) -> (StatusCode, String) {
        let response = error.into_response();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("error bodies are small");
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    /// A libSQL failure carries the connection string, and on a remote database
    /// that string includes the auth token. It is logged (the operator needs it)
    /// and replaced on the wire (the caller must not see it).
    #[tokio::test]
    async fn a_database_error_never_echoes_the_url_or_the_token() {
        let (status, body) = body_of(AppError::Database(
            "libsql://secret-token@host.turso.io".to_string(),
        ))
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(
            !body.contains("secret-token"),
            "the token reached the wire: {body}"
        );
        assert!(
            !body.contains("libsql://"),
            "the URL reached the wire: {body}"
        );
        assert!(body.contains("\"code\":\"storage_unavailable\""), "{body}");
        assert!(
            body.contains("storage backend unavailable"),
            "the fixed message is part of the wire contract: {body}"
        );
    }

    #[tokio::test]
    async fn an_internal_error_is_opaque_too() {
        let (status, body) = body_of(AppError::Internal(
            "R2 GetObject failed with HTTP 500 (code=InternalError)".to_string(),
        ))
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!body.contains("GetObject"), "{body}");
        assert!(!body.contains("InternalError"), "{body}");
        assert!(body.contains("internal server error"), "{body}");
        assert!(body.contains("\"code\":\"internal_error\""), "{body}");
    }

    /// A `4xx` is actionable, so its message survives verbatim.
    #[tokio::test]
    async fn client_errors_stay_actionable() {
        let (status, body) = body_of(AppError::InvalidRequest(
            "unknown status filter".to_string(),
        ))
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.contains("unknown status filter"), "{body}");
    }
}
