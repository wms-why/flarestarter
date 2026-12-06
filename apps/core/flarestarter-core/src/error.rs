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
//! `storage_unavailable`.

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
}

impl From<libsql::Error> for AppError {
    fn from(err: libsql::Error) -> Self {
        tracing::error!(error = %err, "database call failed");
        AppError::Database(err.to_string())
    }
}

impl From<StoreError> for AppError {
    fn from(err: StoreError) -> Self {
        tracing::error!(error = %err, "storage operation failed");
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
        let body = Json(json!({
            "error": {
                "code": self.code(),
                "message": self.to_string(),
            }
        }));
        (status, body).into_response()
    }
}
