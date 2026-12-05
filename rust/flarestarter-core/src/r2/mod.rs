//! Cloudflare R2 (S3-compatible) client signed with AWS Signature V4.
//!
//! Built directly over `hyper` + `hyper-rustls` + `hmac` + `sha2` rather than
//! `aws-sdk-s3`: the SDK raises the MSRV to 1.94 and pulls a credential-provider
//! graph for the four operations this crate actually uses (PUT, GET, DELETE,
//! batch DELETE). SigV4 is ~100 lines of hashing, and it is the same algorithm
//! the Worker's own R2 binding signs with underneath.
//!
//! The bytes are the truth and live in R2; the `object` table is only an index
//! (see `store::jobs`). Nothing here logs an object body, a key that came from a
//! request body, or a credential — `R2Config`'s `Debug` is redacted for the same
//! reason.

use std::{fmt, sync::Once, time::Duration};

use bytes::Bytes;
use chrono::Utc;
use hmac::{Hmac, Mac};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Uri};
use http_body_util::{BodyExt, Full};
use hyper_rustls::HttpsConnector;
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct R2Config {
    /// `https://<account>.r2.cloudflarestorage.com`, or `http://127.0.0.1:9999`
    /// against a local S3-compatible stub in tests.
    pub endpoint: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// R2 ignores the region for routing, but SigV4 still has to name one.
    pub region: String,
    /// Public bucket URL (custom domain or `r2.dev`). Empty when the bucket is
    /// private — the API's own download route is then the only reader.
    pub public_base_url: String,
    pub request_timeout: Duration,
}

impl fmt::Debug for R2Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("R2Config")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("region", &self.region)
            .field("public_base_url", &self.public_base_url)
            .field("request_timeout", &self.request_timeout)
            .finish()
    }
}

pub struct R2Client {
    config: R2Config,
    http: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
}

impl fmt::Debug for R2Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("R2Client")
            .field("config", &self.config)
            .finish()
    }
}

/// Install the `ring` crypto provider idempotently, so feature unification with
/// a dependency that enables `aws-lc-rs` never panics on provider lookup.
///
/// The `ring` provider is deprecated upstream in favour of `aws-lc-rs` because it
/// has no post-quantum key exchange. That is a deliberate trade here: it keeps the
/// build free of a C toolchain (and of the MSRV bump that comes with it), and this
/// process only speaks TLS to R2 and to a Cloudflare Tunnel.
#[allow(deprecated)]
pub fn install_rustls_ring() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = tokio_rustls::rustls::crypto::ring::default_provider().install_default();
    });
}

impl R2Client {
    pub fn new(config: R2Config) -> Result<Self> {
        install_rustls_ring();
        let https = hyper_rustls::HttpsConnectorBuilder::new()
            .with_webpki_roots()
            .https_or_http()
            .enable_http1()
            .build();
        let http = Client::builder(TokioExecutor::new()).build(https);
        Ok(Self { config, http })
    }

    pub fn bucket(&self) -> &str {
        &self.config.bucket
    }

    /// Whether objects can be served straight from R2 (public bucket / custom
    /// domain) instead of through this API.
    pub fn public_base_url(&self) -> &str {
        self.config.public_base_url.trim_end_matches('/')
    }

    pub fn build_public_url(&self, key: &str) -> String {
        get_r2_url(self.public_base_url(), key)
    }

    /// The URL a caller should use to read `key`: the public base when there is
    /// one, else this API's download route.
    pub fn object_url(&self, key: &str) -> String {
        if self.public_base_url().is_empty() {
            format!("/api/v1/objects/{}", encode_key_path(key))
        } else {
            self.build_public_url(key)
        }
    }

    pub async fn put_object(
        &self,
        key: &str,
        body: Bytes,
        content_type: &str,
        content_disposition: Option<&str>,
    ) -> Result<()> {
        let mut extra_headers = vec![("content-type", content_type.to_string())];
        if let Some(disp) = content_disposition.filter(|s| !s.is_empty()) {
            extra_headers.push(("content-disposition", disp.to_string()));
        }

        let (status, resp_body) = self
            .signed_request(Method::PUT, key, None, body, &extra_headers)
            .await?;

        if !status.is_success() {
            return Err(Error::Internal(format_s3_error(
                "PutObject",
                status,
                &resp_body,
            )));
        }
        Ok(())
    }

    pub async fn get_object(&self, key: &str) -> Result<Option<Bytes>> {
        let (status, resp_body) = self
            .signed_request(Method::GET, key, None, Bytes::new(), &[])
            .await?;

        if status.as_u16() == 404 {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(Error::Internal(format_s3_error(
                "GetObject",
                status,
                &resp_body,
            )));
        }
        Ok(Some(resp_body))
    }

    pub async fn delete_object(&self, key: &str) -> Result<()> {
        let (status, resp_body) = self
            .signed_request(Method::DELETE, key, None, Bytes::new(), &[])
            .await?;
        // S3 DELETE is idempotent: deleting a missing key is a success.
        if !status.is_success() && status.as_u16() != 404 {
            return Err(Error::Internal(format_s3_error(
                "DeleteObject",
                status,
                &resp_body,
            )));
        }
        Ok(())
    }

    async fn signed_request(
        &self,
        method: Method,
        key: &str,
        query: Option<&str>,
        payload: Bytes,
        extra_headers: &[(&str, String)],
    ) -> Result<(http::StatusCode, Bytes)> {
        let endpoint = self.config.endpoint.trim_end_matches('/');
        let encoded_path = build_s3_path(&self.config.bucket, key);
        let url_str = match query {
            Some(q) if !q.is_empty() => format!("{endpoint}{encoded_path}?{q}"),
            _ => format!("{endpoint}{encoded_path}"),
        };
        let uri: Uri = url_str
            .parse()
            .map_err(|e| Error::Internal(format!("invalid R2 URI: {e}")))?;

        let host = match uri.port_u16() {
            Some(port) => format!(
                "{}:{}",
                uri.host()
                    .ok_or_else(|| Error::Internal("missing R2 host".into()))?,
                port
            ),
            None => uri
                .host()
                .ok_or_else(|| Error::Internal("missing R2 host".into()))?
                .to_string(),
        };

        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = hex::encode(Sha256::digest(&payload));

        let mut canonical_headers: Vec<(String, String)> = vec![
            ("host".to_string(), host.clone()),
            ("x-amz-content-sha256".to_string(), payload_hash.clone()),
            ("x-amz-date".to_string(), amz_date.clone()),
        ];
        for (k, v) in extra_headers {
            canonical_headers.push((k.to_ascii_lowercase(), trimall(v)));
        }
        canonical_headers.sort_by(|a, b| a.0.cmp(&b.0));

        let signed_headers = canonical_headers
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");

        let mut canonical_header_block = String::new();
        for (k, v) in &canonical_headers {
            canonical_header_block.push_str(k);
            canonical_header_block.push(':');
            canonical_header_block.push_str(v);
            canonical_header_block.push('\n');
        }

        let canonical_query = query.unwrap_or("");
        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            encoded_path,
            canonical_query,
            canonical_header_block,
            signed_headers,
            payload_hash
        );

        let region = self.config.region.as_str();
        let scope = format!("{date_stamp}/{region}/s3/aws4_request");
        let canonical_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
        let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}");

        let signing_key = derive_signing_key(&self.config.secret_access_key, &date_stamp, region);
        let signature = hex::encode(hmac_sha256(&signing_key, string_to_sign.as_bytes()));
        let authorization = format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            self.config.access_key_id, scope, signed_headers, signature
        );

        let mut headers = HeaderMap::new();
        for (k, v) in canonical_headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| Error::Internal(format!("invalid R2 header name: {e}")))?;
            let val = HeaderValue::from_str(&v)
                .map_err(|e| Error::Internal(format!("invalid R2 header value: {e}")))?;
            headers.insert(name, val);
        }
        headers.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_str(&authorization)
                .map_err(|e| Error::Internal(format!("invalid R2 auth header: {e}")))?,
        );

        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(hdrs) = builder.headers_mut() {
            *hdrs = headers;
        }
        let req = builder
            .body(Full::new(payload))
            .map_err(|e| Error::Internal(format!("failed to build R2 request: {e}")))?;

        let resp = tokio::time::timeout(self.config.request_timeout, self.http.request(req))
            .await
            .map_err(|_| Error::Internal("R2 request timed out".to_string()))?
            .map_err(|e| Error::Internal(format!("R2 transport error: {e}")))?;

        let status = resp.status();
        let bytes = tokio::time::timeout(self.config.request_timeout, resp.into_body().collect())
            .await
            .map_err(|_| Error::Internal("R2 response read timed out".to_string()))?
            .map_err(|e| Error::Internal(format!("R2 body read error: {e}")))?
            .to_bytes();

        Ok((status, bytes))
    }
}

/// Reject a caller-supplied object key that could escape its prefix or turn
/// into a redirect: empty, absolute, traversal, control characters, or `..`.
///
/// R2 would accept most of these; the point is that one Worker never writes
/// outside the namespace it names, and a key is never a URL.
pub fn sanitize_object_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        segments.push(segment);
    }
    Some(segments.join("/"))
}

/// Percent-encode a key for use in a URL path, keeping the separators.
pub fn encode_key_path(key: &str) -> String {
    key.trim_start_matches('/')
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(encode_s3_segment)
        .collect::<Vec<_>>()
        .join("/")
}

/// Format an ASCII-safe `Content-Disposition` with an RFC 5987 UTF-8 fallback.
pub fn format_content_disposition(kind: &str, filename: &str) -> String {
    let clean_kind = match kind.trim().to_ascii_lowercase().as_str() {
        "inline" => "inline",
        _ => "attachment",
    };
    let safe_name = sanitize_filename_component(filename);
    let ascii_fallback: String = safe_name
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_ascii_control() && !matches!(c, '"' | '\\' | ';') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii_name = if ascii_fallback.is_empty() {
        "file.bin"
    } else {
        ascii_fallback.as_str()
    };
    if safe_name.is_empty() || ascii_name == safe_name {
        format!("{clean_kind}; filename=\"{ascii_name}\"")
    } else {
        let encoded_utf8 =
            percent_encoding::utf8_percent_encode(&safe_name, percent_encoding::NON_ALPHANUMERIC);
        format!("{clean_kind}; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded_utf8}")
    }
}

/// Join a public base with a key, percent-encoding the path segments.
pub fn get_r2_url(r2_domain: &str, key: &str) -> String {
    let base = r2_domain.trim_end_matches('/');
    let encoded_key = encode_key_path(key);
    if base.is_empty() {
        format!("/{encoded_key}")
    } else {
        format!("{base}/{encoded_key}")
    }
}

fn sanitize_filename_component(raw: &str) -> String {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .replace("..", "");
    base.chars()
        .map(|c| {
            if c.is_control() || matches!(c, '?' | '#' | '"' | '\\') {
                '_'
            } else {
                c
            }
        })
        .collect()
}

fn trimall(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn format_s3_error(op: &str, status: http::StatusCode, body: &[u8]) -> String {
    match extract_xml_tag(body, "Code") {
        Some(code) => format!("R2 {op} failed with HTTP {} (code={code})", status.as_u16()),
        None => format!("R2 {op} failed with HTTP {}", status.as_u16()),
    }
}

fn extract_xml_tag(body: &[u8], tag: &str) -> Option<String> {
    let xml = std::str::from_utf8(body).ok()?;
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)?;
    let inner = xml[start..start + end].trim();
    if inner.is_empty() {
        None
    } else {
        Some(inner.chars().take(64).collect())
    }
}

fn build_s3_path(bucket: &str, key: &str) -> String {
    let clean_bucket = encode_s3_segment(bucket.trim_matches('/'));
    if key.is_empty() {
        return format!("/{clean_bucket}/");
    }
    format!("/{clean_bucket}/{}", encode_key_path(key))
}

fn encode_s3_segment(seg: &str) -> String {
    const ASCII_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(seg, ASCII_SET).to_string()
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC can take key of any size");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

fn derive_signing_key(secret: &str, date_stamp: &str, region: &str) -> [u8; 32] {
    let k_secret = format!("AWS4{secret}");
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    hmac_sha256(&k_service, b"aws4_request")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_cannot_escape_their_prefix() {
        assert_eq!(
            sanitize_object_key("avatars/u1.png").as_deref(),
            Some("avatars/u1.png")
        );
        assert_eq!(sanitize_object_key("/a//b.png").as_deref(), None);
        assert_eq!(sanitize_object_key("a/../b").as_deref(), None);
        assert_eq!(sanitize_object_key("a/./b").as_deref(), None);
        assert_eq!(sanitize_object_key("   ").as_deref(), None);
        assert_eq!(sanitize_object_key("a\u{0}b").as_deref(), None);
    }

    #[test]
    fn urls_and_keys_round_trip() {
        assert_eq!(
            get_r2_url("https://pub.example.com/", "/avatars/u1 x.png"),
            "https://pub.example.com/avatars/u1%20x.png"
        );
        // No public base: the API's own route is the URL.
        assert_eq!(get_r2_url("", "avatars/u1.png"), "/avatars/u1.png");
        assert_eq!(encode_key_path("/a/b c.png"), "a/b%20c.png");
    }

    #[test]
    fn content_disposition_is_ascii_safe() {
        assert_eq!(
            format_content_disposition("attachment", "report.pdf"),
            "attachment; filename=\"report.pdf\""
        );
        let inline = format_content_disposition("inline", "照片.png");
        assert!(
            inline.starts_with("inline; filename=\"__.png\"; filename*=UTF-8''"),
            "{inline}"
        );
    }

    #[test]
    fn signed_header_canonicalisation_collapses_whitespace() {
        assert_eq!(trimall("a   b\tc"), "a b c");
    }
}
