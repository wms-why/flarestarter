//! `flarestarter-core` — the long-lived sidecar behind the Worker.
//!
//! The Worker (`src/` on the TypeScript side) is good at request-scoped work and
//! bad at everything that outlives a request: a job that must be retried for ten
//! minutes, a file that must be read back as a stream, a slow third-party call.
//! Those live here, in a process that never gets evicted.
//!
//! Three pieces, each with one job:
//!
//! - `store` — Turso (libSQL) is the queue *and* the store. No in-process queue:
//!   the atomic claim in `store::jobs` is the only coordination, so several core
//!   instances can share one database.
//! - `r2` — Cloudflare R2 over the S3 API, signed with SigV4 in-process (no
//!   `aws-sdk-s3`, which would raise the MSRV for one PUT).
//! - `auth` — every API request carries an HMAC signature over method, path,
//!   query, timestamp, request id and body hash. The tunnel hides the origin
//!   from the internet; the signature says *who* is calling.
//!
//! The Worker reaches this process through a Cloudflare Tunnel that
//! `cloudflared` opens outbound from the VPS — no inbound port, no public
//! hostname. See `deploy/README.md` and `/docs/platform/rust-core` in the app.

#![forbid(unsafe_code)]
#![warn(missing_debug_implementations)]

pub mod api;
pub mod auth;
pub mod config;
pub mod error;
pub mod r2;
pub mod store;
pub mod worker;

/// The crate version, reported by `GET /version` and `--help`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
