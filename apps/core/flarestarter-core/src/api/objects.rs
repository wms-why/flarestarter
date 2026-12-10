//! `/api/v1/objects` — the R2 side of the core.
//!
//! The split with the Worker's own `BUCKET` binding is intentional and worth
//! stating: a Worker should upload small, request-scoped files straight to R2
//! (one binding call, no extra hop). This API exists for the other case — work
//! that has to happen next to the bytes: rewriting an image, extracting text,
//! validating a format the Worker has no CPU budget for — and for the index that
//! lets the Worker list what exists without walking the bucket.
//!
//! R2 is the source of truth for bytes; the `object` table is only an index, so
//! a divergence is repaired by the next upload of the same key, and a missing row
//! never hides a live object.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    api::{clamp_limit, escape_like, AppState},
    error::AppError,
    r2::{format_content_disposition, sanitize_object_key, R2Client},
};

/// Longest custom content type accepted; anything longer is junk, not a MIME type.
const MAX_CONTENT_TYPE_LEN: usize = 255;

#[derive(Debug, Serialize)]
pub struct ObjectMeta {
    pub key: String,
    pub content_type: String,
    pub size: i64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
    /// The public URL when the bucket has one, else this API's download route.
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub struct ListObjectsQuery {
    pub prefix: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct ListObjectsResponse {
    pub objects: Vec<ObjectMeta>,
}

/// `PUT /api/v1/objects/{*key}`
pub async fn put_object(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<ObjectMeta>), AppError> {
    let key = sanitize_object_key(&key)
        .ok_or_else(|| AppError::InvalidRequest("invalid object key".to_string()))?;
    let r2 = require_r2(&state)?;
    if body.is_empty() {
        return Err(AppError::InvalidRequest("object body is empty".to_string()));
    }

    let content_type = content_type_of(&headers);
    let sha256 = hex::encode(Sha256::digest(&body));

    // Bytes are written first: a row pointing at an object that was never
    // written is worse than an object the index has not seen yet.
    r2.put_object(&key, body.clone(), &content_type, None)
        .await?;

    let created_at = Utc::now();
    let size = body.len() as i64;
    state
        .store
        .conn()
        .execute(
            "INSERT INTO object (key, content_type, size, sha256, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
                 content_type = excluded.content_type,
                 size = excluded.size,
                 sha256 = excluded.sha256,
                 created_at = excluded.created_at",
            libsql::params![
                key.clone(),
                content_type.clone(),
                size,
                sha256.clone(),
                crate::store::format_ts(created_at),
            ],
        )
        .await?;

    Ok((
        StatusCode::CREATED,
        Json(ObjectMeta {
            url: r2.object_url(&key),
            key,
            content_type,
            size,
            sha256,
            created_at,
        }),
    ))
}

/// `GET /api/v1/objects/{*key}`
pub async fn get_object(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Result<Response, AppError> {
    let key = sanitize_object_key(&key)
        .ok_or_else(|| AppError::InvalidRequest("invalid object key".to_string()))?;
    let r2 = require_r2(&state)?;

    let bytes = r2
        .get_object(&key)
        .await?
        .ok_or_else(|| AppError::NotFound("object".to_string()))?;

    let content_type = metadata_for(state.store.conn(), &key)
        .await?
        .map(|meta| meta.content_type)
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let filename = key.rsplit('/').next().unwrap_or("file.bin");

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        content_type
            .parse()
            .unwrap_or_else(|_| header::HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        format_content_disposition("inline", filename)
            .parse()
            .unwrap_or_else(|_| header::HeaderValue::from_static("inline")),
    );
    // The content type comes from the uploader (`put_object` does not trust it,
    // but it does store it), so a caller must not let the browser sniff it into
    // something executable. `nosniff` is the only thing standing between an
    // uploaded `.html` and a script running on this origin.
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    Ok((headers, bytes).into_response())
}

/// `DELETE /api/v1/objects/{*key}`
pub async fn delete_object(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Result<StatusCode, AppError> {
    let key = sanitize_object_key(&key)
        .ok_or_else(|| AppError::InvalidRequest("invalid object key".to_string()))?;
    let r2 = require_r2(&state)?;

    r2.delete_object(&key).await?;
    state
        .store
        .conn()
        .execute("DELETE FROM object WHERE key = ?", libsql::params![key])
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/v1/objects?prefix=&limit=`
pub async fn list_objects(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListObjectsQuery>,
) -> Result<Json<ListObjectsResponse>, AppError> {
    let limit = clamp_limit(query.limit, 50, 200);
    let prefix = query.prefix.unwrap_or_default();
    let r2 = require_r2(&state)?;

    let mut rows = if prefix.trim().is_empty() {
        state
            .store
            .conn()
            .query(
                "SELECT key, content_type, size, sha256, created_at FROM object
                 ORDER BY key ASC LIMIT ?",
                libsql::params![limit],
            )
            .await?
    } else {
        state
            .store
            .conn()
            .query(
                "SELECT key, content_type, size, sha256, created_at FROM object
                 WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC LIMIT ?",
                libsql::params![format!("{}%", escape_like(prefix.trim())), limit],
            )
            .await?
    };

    let mut objects = Vec::new();
    while let Some(row) = rows.next().await? {
        objects.push(ObjectMeta {
            key: row.get(0)?,
            content_type: row.get(1)?,
            size: row.get(2)?,
            sha256: row.get(3)?,
            created_at: crate::store::parse_ts(&row.get::<String>(4)?)
                .map_err(|err| AppError::Internal(format!("stored timestamp is invalid: {err}")))?,
            url: String::new(),
        });
    }
    for object in &mut objects {
        object.url = r2.object_url(&object.key);
    }
    Ok(Json(ListObjectsResponse { objects }))
}

fn require_r2(state: &AppState) -> Result<&Arc<R2Client>, AppError> {
    state.r2.as_ref().ok_or_else(|| {
        AppError::NotImplemented(
            "object storage is not configured on this instance: add an [r2] section to the config file"
                .to_string(),
        )
    })
}

async fn metadata_for(
    conn: &libsql::Connection,
    key: &str,
) -> Result<Option<ObjectMeta>, AppError> {
    let mut rows = conn
        .query(
            "SELECT key, content_type, size, sha256, created_at FROM object WHERE key = ?",
            libsql::params![key],
        )
        .await?;
    let Some(row) = rows.next().await? else {
        return Ok(None);
    };
    Ok(Some(ObjectMeta {
        key: row.get(0)?,
        content_type: row.get(1)?,
        size: row.get(2)?,
        sha256: row.get(3)?,
        created_at: crate::store::parse_ts(&row.get::<String>(4)?)
            .map_err(|err| AppError::Internal(format!("stored timestamp is invalid: {err}")))?,
        url: String::new(),
    }))
}

fn content_type_of(headers: &HeaderMap) -> String {
    let raw = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("application/octet-stream");
    if raw.len() > MAX_CONTENT_TYPE_LEN || raw.chars().any(char::is_control) {
        return "application/octet-stream".to_string();
    }
    raw.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers_with(content_type: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, content_type.parse().unwrap());
        headers
    }

    #[test]
    fn a_missing_content_type_becomes_octet_stream() {
        assert_eq!(
            content_type_of(&HeaderMap::new()),
            "application/octet-stream"
        );
        assert_eq!(content_type_of(&headers_with("image/png")), "image/png");
    }

    #[test]
    fn a_junk_content_type_is_normalised_not_trusted() {
        assert_eq!(
            content_type_of(&headers_with("   ")),
            "application/octet-stream"
        );
        assert_eq!(
            content_type_of(&headers_with(&"a".repeat(MAX_CONTENT_TYPE_LEN + 1))),
            "application/octet-stream"
        );
    }
}
