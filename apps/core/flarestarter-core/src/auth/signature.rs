//! HMAC request signing — the Rust half of the contract.
//!
//! The Worker half is `apps/web/src/features/rust/signature.ts`; both build the same
//! canonical bytes, and the test vector at the bottom of this file is shared
//! verbatim with `signature.node.test.ts`. If one side changes the layout, that
//! test fails on both sides — which is the only way two implementations of a
//! signature format stay honest.
//!
//! ```text
//! v1
//! <METHOD>
//! <PATH>
//! <QUERY>
//! <X-Timestamp>
//! <X-Request-Id>
//! <sha256(body) as lowercase hex>
//! ```
//!
//! Design notes that are contract, not implementation detail:
//!
//! - **The query is signed as sent**, no re-encoding. Normalising it would mean
//!   two percent-encoders agreeing on everything (`+` vs `%20`, `~`, `*`), which
//!   they never do. The caller emits canonical order; this side reads the raw
//!   query string.
//! - **Requests carry three headers, not two.** `X-Timestamp` bounds *when* a
//!   captured request can be replayed (±5 min); `X-Request-Id` is the dedupe key
//!   that stops a replay *inside* that window. Both are inside the signature, so
//!   neither can be rewritten.
//! - **One rejection for every reason.** The caller always gets the same opaque
//!   `unauthorized`; the *reason* goes to the log, so an operator can tell a
//!   drifted clock from a wrong secret without handing an attacker a probe.

use std::{collections::HashMap, sync::Mutex};

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

/// Bumped only with a breaking change to the canonical string.
pub const SIGNATURE_VERSION: &str = "v1";

/// Default tolerance for clock drift, in seconds. Mirrored by
/// `MAX_CLOCK_SKEW_SECONDS` in `apps/web/src/features/rust/signature.ts`.
pub const MAX_CLOCK_SKEW_SECONDS: i64 = 300;

/// Upper bound on remembered request ids before a forced prune. At ~64 bytes an
/// entry this is a few MiB; a burst that large means something is looping.
const MAX_REPLAY_ENTRIES: usize = 100_000;

/// Why a signature was refused. Never returned to the caller verbatim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyError {
    MissingSignature,
    MissingTimestamp,
    MissingRequestId,
    MalformedSignature,
    MalformedTimestamp,
    MalformedRequestId,
    StaleTimestamp,
    BadSignature,
    Replayed,
}

impl std::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let text = match self {
            VerifyError::MissingSignature => "missing signature header",
            VerifyError::MissingTimestamp => "missing timestamp header",
            VerifyError::MissingRequestId => "missing request id header",
            VerifyError::MalformedSignature => "malformed signature header",
            VerifyError::MalformedTimestamp => "malformed timestamp header",
            VerifyError::MalformedRequestId => "malformed request id header",
            VerifyError::StaleTimestamp => "timestamp outside the accepted window",
            VerifyError::BadSignature => "signature does not match",
            VerifyError::Replayed => "request id already used",
        };
        f.write_str(text)
    }
}

impl std::error::Error for VerifyError {}

/// The three headers a signed request carries, already extracted.
#[derive(Debug, Clone, Copy)]
pub struct SignatureHeaders<'a> {
    pub signature: Option<&'a str>,
    pub timestamp: Option<&'a str>,
    pub request_id: Option<&'a str>,
}

/// A header set that passed every check that does not need the body.
///
/// It exists so the middleware can refuse an unauthenticated request *before*
/// buffering up to `http.max_body_bytes` of it: shape, freshness and request-id
/// format are all header-locally checkable, and only the HMAC needs the bytes.
/// Nothing in here is a secret (a digest the caller already sent, a timestamp, a
/// request id), so `Debug` is derived.
#[derive(Debug)]
pub(crate) struct ParsedSignature {
    signature: Vec<u8>,
    timestamp: i64,
    /// The timestamp exactly as sent: the canonical string signs the header
    /// value, so re-formatting the parsed integer would change the bytes.
    timestamp_raw: String,
    request_id: String,
}

/// Verifies signatures and remembers the request ids it accepted.
pub struct SignatureVerifier {
    secrets: Vec<Vec<u8>>,
    max_skew_seconds: i64,
    replay: Mutex<ReplayCache>,
}

impl std::fmt::Debug for SignatureVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignatureVerifier")
            .field(
                "secrets",
                &format_args!("[{} redacted]", self.secrets.len()),
            )
            .field("max_skew_seconds", &self.max_skew_seconds)
            .finish_non_exhaustive()
    }
}

impl SignatureVerifier {
    /// `secrets` is a rotation window: any of them is accepted, so a Worker can
    /// be deployed with the new secret before the old one is dropped.
    pub fn new(secrets: Vec<Vec<u8>>, max_skew_seconds: i64) -> Self {
        Self {
            secrets,
            max_skew_seconds: max_skew_seconds.clamp(1, 86_400),
            replay: Mutex::new(ReplayCache::default()),
        }
    }

    pub fn max_skew_seconds(&self) -> i64 {
        self.max_skew_seconds
    }

    /// Full check: shape, freshness, HMAC, then replay.
    ///
    /// `query` is the raw query string as received (`""` when absent), and
    /// `body` the exact bytes — the signature is over what was sent, so the body
    /// must be buffered before this runs. Callers that must reject a bad header
    /// set *before* buffering call [`Self::verify_headers`] first and
    /// [`Self::verify_body`] once the bytes exist; this is the two of them.
    pub fn verify(
        &self,
        headers: SignatureHeaders<'_>,
        method: &str,
        path: &str,
        query: &str,
        body: &[u8],
        now: DateTime<Utc>,
    ) -> Result<(), VerifyError> {
        let parsed = self.verify_headers(headers, now)?;
        self.verify_body(parsed, method, path, query, body, now)
    }

    /// Everything that can be decided from the headers alone: presence,
    /// request-id shape, timestamp parse and clock window, signature shape.
    ///
    /// Deliberately does **not** touch the replay cache: only a request whose
    /// HMAC matched may enter it, or an unauthenticated caller could fill the
    /// map and evict the ids that matter.
    pub(crate) fn verify_headers(
        &self,
        headers: SignatureHeaders<'_>,
        now: DateTime<Utc>,
    ) -> Result<ParsedSignature, VerifyError> {
        let signature_header = headers.signature.ok_or(VerifyError::MissingSignature)?;
        let timestamp_raw = headers.timestamp.ok_or(VerifyError::MissingTimestamp)?;
        let request_id = headers.request_id.ok_or(VerifyError::MissingRequestId)?;

        let request_id = normalize_request_id(request_id)?;
        let timestamp: i64 = timestamp_raw
            .trim()
            .parse()
            .map_err(|_| VerifyError::MalformedTimestamp)?;

        let skew = (now.timestamp() - timestamp).abs();
        if skew > self.max_skew_seconds {
            return Err(VerifyError::StaleTimestamp);
        }

        let presented = signature_header
            .trim()
            .strip_prefix(SIGNATURE_VERSION)
            .and_then(|rest| rest.strip_prefix('='))
            .ok_or(VerifyError::MalformedSignature)?;
        if presented.len() != 64 {
            return Err(VerifyError::MalformedSignature);
        }
        let signature = hex::decode(presented).map_err(|_| VerifyError::MalformedSignature)?;

        Ok(ParsedSignature {
            signature,
            timestamp,
            timestamp_raw: timestamp_raw.trim().to_string(),
            request_id,
        })
    }

    /// The body half: HMAC first, replay cache second. A signature that does not
    /// match never reaches the cache.
    pub(crate) fn verify_body(
        &self,
        parsed: ParsedSignature,
        method: &str,
        path: &str,
        query: &str,
        body: &[u8],
        now: DateTime<Utc>,
    ) -> Result<(), VerifyError> {
        let canonical = canonical_request_string(
            method,
            path,
            query,
            &parsed.timestamp_raw,
            &parsed.request_id,
            &body_sha256_hex(body),
        );
        if !self.matches_any_secret(&canonical, &parsed.signature) {
            return Err(VerifyError::BadSignature);
        }

        // Only *accepted* ids enter the cache: otherwise an unauthenticated
        // caller could fill the map and evict the ids that matter.
        let expires_at = parsed.timestamp + self.max_skew_seconds * 2;
        let mut cache = self
            .replay
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !cache.insert(&parsed.request_id, expires_at, now.timestamp()) {
            return Err(VerifyError::Replayed);
        }
        Ok(())
    }

    /// Constant-time comparison against every configured secret, without
    /// short-circuiting: an early return would leak *which* secret matched,
    /// which during a rotation is information about the old key.
    fn matches_any_secret(&self, canonical: &str, presented: &[u8]) -> bool {
        let mut matched = false;
        for secret in &self.secrets {
            let expected = hex::decode(hmac_sha256_hex(secret, canonical.as_bytes()))
                .expect("we just hex-encoded it");
            matched |= presented.ct_eq(&expected).unwrap_u8() == 1;
        }
        matched
    }
}

/// The bytes that get signed. Shared by both halves of the contract; the test
/// vector below pins the layout.
pub fn canonical_request_string(
    method: &str,
    path: &str,
    query: &str,
    timestamp: &str,
    request_id: &str,
    body_sha256_hex: &str,
) -> String {
    let path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    [
        SIGNATURE_VERSION.to_string(),
        method.to_ascii_uppercase(),
        path,
        query.to_string(),
        timestamp.to_string(),
        request_id.to_string(),
        body_sha256_hex.to_string(),
    ]
    .join("\n")
}

/// Lowercase hex SHA-256 of the raw body (`""` hashes the empty input).
pub fn body_sha256_hex(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

fn hmac_sha256_hex(secret: &[u8], data: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(data);
    hex::encode(mac.finalize().into_bytes())
}

/// 32 lowercase hex chars, nothing else. A malformed id is refused before it can
/// become a cache key.
fn normalize_request_id(raw: &str) -> Result<String, VerifyError> {
    let trimmed = raw.trim();
    if trimmed.len() != 32 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(VerifyError::MalformedRequestId);
    }
    Ok(trimmed.to_ascii_lowercase())
}

#[derive(Debug, Default)]
struct ReplayCache {
    /// request id -> unix second at which its timestamp is too old to be valid
    /// anyway, so the id no longer needs remembering.
    seen: HashMap<String, i64>,
    last_prune: i64,
}

impl ReplayCache {
    /// Returns false when the id was already accepted.
    fn insert(&mut self, request_id: &str, expires_at: i64, now: i64) -> bool {
        if now.saturating_sub(self.last_prune) > 60 || self.seen.len() >= MAX_REPLAY_ENTRIES {
            self.prune(now);
        }
        if self.seen.contains_key(request_id) {
            return false;
        }
        self.seen.insert(request_id.to_string(), expires_at);
        true
    }

    fn prune(&mut self, now: i64) {
        self.seen.retain(|_, expires_at| *expires_at >= now);
        self.last_prune = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vector shared with `apps/web/src/features/rust/signature.node.test.ts`.
    /// Both sides assert this exact string and this exact signature.
    const VECTOR_SECRET: &str = "0123456789abcdef0123456789abcdef";
    const VECTOR_TIMESTAMP: &str = "1767225600";
    const VECTOR_REQUEST_ID: &str = "00112233445566778899aabbccddeeff";
    const VECTOR_SIGNATURE: &str =
        "2a3bc94f47289f849d740f7ef7c09502f3d4c98610e8f116fd1d660b42892469";
    const VECTOR_CANONICAL: &str =
        "v1\nPOST\n/api/v1/jobs\n\n1767225600\n00112233445566778899aabbccddeeff\n";

    fn verifier() -> SignatureVerifier {
        SignatureVerifier::new(vec![VECTOR_SECRET.as_bytes().to_vec()], 300)
    }

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_767_225_600, 0).unwrap()
    }

    fn headers<'a>(signature: &'a str) -> SignatureHeaders<'a> {
        SignatureHeaders {
            signature: Some(signature),
            timestamp: Some(VECTOR_TIMESTAMP),
            request_id: Some(VECTOR_REQUEST_ID),
        }
    }

    #[test]
    fn the_shared_vector_signs_the_same_bytes() {
        let body = br#"{"kind":"noop"}"#;
        let canonical = canonical_request_string(
            "POST",
            "/api/v1/jobs",
            "",
            VECTOR_TIMESTAMP,
            VECTOR_REQUEST_ID,
            &body_sha256_hex(body),
        );
        assert!(
            canonical.starts_with(VECTOR_CANONICAL),
            "the canonical prefix drifted:\n{canonical}"
        );
        assert_eq!(
            hmac_sha256_hex(VECTOR_SECRET.as_bytes(), canonical.as_bytes()),
            VECTOR_SIGNATURE
        );
    }

    #[test]
    fn a_matching_signature_is_accepted() {
        let body = br#"{"kind":"noop"}"#;
        let signature = format!("v1={VECTOR_SIGNATURE}");
        verifier()
            .verify(headers(&signature), "POST", "/api/v1/jobs", "", body, now())
            .unwrap();
    }

    #[test]
    fn every_rejection_has_its_own_reason() {
        let body = b"";
        let v = verifier();
        assert_eq!(
            v.verify(
                SignatureHeaders {
                    signature: None,
                    timestamp: Some(VECTOR_TIMESTAMP),
                    request_id: Some(VECTOR_REQUEST_ID),
                },
                "GET",
                "/healthz",
                "",
                body,
                now()
            ),
            Err(VerifyError::MissingSignature)
        );
        // Wrong version prefix, wrong length, non-hex: all "malformed".
        for bad in ["v2=abc", "v1=zz", "abc"] {
            assert!(matches!(
                v.verify(headers(bad), "GET", "/healthz", "", body, now()),
                Err(VerifyError::MalformedSignature)
            ));
        }
        // A timestamp outside the window is stale, even with a valid signature.
        let stale = SignatureHeaders {
            signature: Some("v1=00"),
            timestamp: Some("1767225600"),
            request_id: Some(VECTOR_REQUEST_ID),
        };
        let later = now() + chrono::Duration::seconds(301);
        assert_eq!(
            v.verify(stale, "GET", "/healthz", "", body, later),
            Err(VerifyError::StaleTimestamp)
        );
    }

    #[test]
    fn a_replayed_request_id_is_refused() {
        let body = br#"{"kind":"noop"}"#;
        let signature = format!("v1={VECTOR_SIGNATURE}");
        let v = verifier();
        v.verify(headers(&signature), "POST", "/api/v1/jobs", "", body, now())
            .unwrap();
        assert_eq!(
            v.verify(headers(&signature), "POST", "/api/v1/jobs", "", body, now()),
            Err(VerifyError::Replayed)
        );
    }

    #[test]
    fn the_query_is_signed_verbatim() {
        let body = b"";
        let timestamp = VECTOR_TIMESTAMP;
        let canonical = canonical_request_string(
            "GET",
            "/api/v1/jobs",
            "limit=2&status=pending",
            timestamp,
            VECTOR_REQUEST_ID,
            &body_sha256_hex(body),
        );
        let signature = format!(
            "v1={}",
            hmac_sha256_hex(VECTOR_SECRET.as_bytes(), canonical.as_bytes())
        );
        let v = verifier();
        v.verify(
            headers(&signature),
            "GET",
            "/api/v1/jobs",
            "limit=2&status=pending",
            body,
            now(),
        )
        .unwrap();
        // Re-ordering the query changes the canonical string, hence the signature.
        assert_eq!(
            v.verify(
                headers(&signature),
                "GET",
                "/api/v1/jobs",
                "status=pending&limit=2",
                body,
                now()
            ),
            Err(VerifyError::BadSignature)
        );
    }

    #[test]
    fn a_rotated_secret_accepts_both_until_removed() {
        let body = b"";
        let canonical = canonical_request_string(
            "GET",
            "/healthz",
            "",
            VECTOR_TIMESTAMP,
            VECTOR_REQUEST_ID,
            &body_sha256_hex(body),
        );
        let signature = format!(
            "v1={}",
            hmac_sha256_hex(b"the-new-secret-the-new-secret-32x", canonical.as_bytes())
        );
        let v = SignatureVerifier::new(
            vec![
                VECTOR_SECRET.as_bytes().to_vec(),
                b"the-new-secret-the-new-secret-32x".to_vec(),
            ],
            300,
        );
        v.verify(headers(&signature), "GET", "/healthz", "", body, now())
            .unwrap();
    }

    #[test]
    fn request_ids_must_be_32_hex_chars() {
        assert!(normalize_request_id("00112233445566778899aabbccddeeff").is_ok());
        assert!(normalize_request_id("00112233445566778899AABBCCDDEEFF").is_ok());
        assert!(normalize_request_id("0011").is_err());
        assert!(normalize_request_id("00112233445566778899aabbccddeefg").is_err());
    }

    #[test]
    fn expired_entries_are_pruned() {
        let mut cache = ReplayCache::default();
        // Expires at t=10. Replaying at t=0 is blocked...
        assert!(cache.insert("a", 10, 0));
        assert!(!cache.insert("a", 10, 0));
        // ...and 61s later the periodic prune drops it, so the id is free again.
        // (Its timestamp would be far outside the window by then, which is why
        // dropping it is safe: a stale request cannot reach this code.)
        assert!(cache.insert("a", 200, 61));
        assert_eq!(cache.seen["a"], 200);
    }

    /// The split exists so the middleware can refuse a request before buffering
    /// its body. That is only safe if the header half is side-effect free: an
    /// unauthenticated caller must not be able to claim request ids.
    #[test]
    fn a_header_only_check_never_claims_the_request_id() {
        let v = verifier();
        let signature = format!("v1={VECTOR_SIGNATURE}");
        let h = headers(&signature);
        v.verify_headers(h, now()).unwrap();
        v.verify_headers(h, now()).unwrap();
        // The id is still free, so the full check (which does claim it) passes...
        v.verify(h, "POST", "/api/v1/jobs", "", br#"{"kind":"noop"}"#, now())
            .unwrap();
        // ...and only then is a second one refused.
        assert_eq!(
            v.verify(h, "POST", "/api/v1/jobs", "", br#"{"kind":"noop"}"#, now()),
            Err(VerifyError::Replayed)
        );
    }

    /// Same guarantee from the other side: a body that does not match the
    /// signature never enters the replay cache, so a wrong-secret request cannot
    /// burn the victim's request id.
    #[test]
    fn a_bad_signature_is_never_remembered() {
        let v = SignatureVerifier::new(vec![b"the-real-secret-the-real-secret-32x".to_vec()], 300);
        let signature = format!("v1={VECTOR_SIGNATURE}");
        assert_eq!(
            v.verify(headers(&signature), "POST", "/api/v1/jobs", "", b"", now()),
            Err(VerifyError::BadSignature)
        );
        let claims = v
            .replay
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .seen
            .len();
        assert_eq!(
            claims, 0,
            "an unauthenticated request entered the replay cache"
        );
    }
}
