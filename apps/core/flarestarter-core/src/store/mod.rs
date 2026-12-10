//! Turso (libSQL) access.
//!
//! One local file (`file:./data/core.db`, `:memory:`) and a remote Turso
//! database (`libsql://…`, `https://…`) sit behind the same `Store`, because
//! development and production must exercise the same SQL: a migration that only
//! ever ran against a local file is not a migration that works in production.
//!
//! Concurrency model in one sentence: **one connection, many tasks.** libSQL's
//! `Connection` is `Sync` and serialises statements internally; the coordination
//! between consumers is the atomic claim in `jobs.rs`, not process memory.

use std::{path::Path, time::Duration};

use anyhow::{Context, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use libsql::{Builder, Connection, Database};

pub mod jobs;

pub use jobs::{
    AttemptOutcome, AttemptRecord, Job, JobStatus, NewJob, QueueStats, RecoveryOutcome,
};

/// The embedded migrations, in order. The name is the primary key of
/// `schema_migration`, so a partially applied run resumes cleanly.
const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_init", include_str!("../../migrations/0001_init.sql")),
    (
        "0002_indexes",
        include_str!("../../migrations/0002_indexes.sql"),
    ),
];

/// Lowest fraction of the exponential delay a retry may wait for, and the floor
/// under every computed delay. See [`backoff_delay`].
const JITTER_FLOOR: f64 = 0.8;
const MIN_BACKOFF: Duration = Duration::from_secs(1);

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Sql(#[from] libsql::Error),
    #[error("invalid stored value: {0}")]
    Decode(String),
    #[error("queue invariant violated: {0}")]
    Invariant(String),
}

pub struct Store {
    /// Held only to keep the database handle alive for the process lifetime.
    _db: Database,
    conn: Connection,
    is_remote: bool,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store")
            .field("is_remote", &self.is_remote)
            .finish_non_exhaustive()
    }
}

impl Store {
    /// Open either a remote Turso database or a local libSQL file.
    ///
    /// Remote URLs are recognised by scheme (`libsql`, `http`, `https`, `ws`,
    /// `wss`); everything else is a local path, with an optional `file:` prefix
    /// and `:memory:` accepted.
    pub async fn open(url: &str, auth_token: &str) -> Result<Self> {
        let remote = is_remote(url);
        let db = if remote {
            Builder::new_remote(url.to_string(), auth_token.to_string())
                .build()
                .await
                .with_context(|| format!("cannot open remote Turso database {url}"))?
        } else {
            let path = url.strip_prefix("file:").unwrap_or(url);
            if path != ":memory:" {
                if let Some(parent) = Path::new(path).parent() {
                    if !parent.as_os_str().is_empty() {
                        std::fs::create_dir_all(parent)
                            .with_context(|| format!("cannot create {parent:?}"))?;
                    }
                }
            }
            Builder::new_local(path)
                .build()
                .await
                .with_context(|| format!("cannot open local libSQL database at {path}"))?
        };

        let conn = db.connect().context("cannot open a libSQL connection")?;
        if !remote {
            // WAL keeps reads from blocking the consumer's writes; the busy
            // timeout covers the rare moment both want the write lock.
            let _ = conn.execute("PRAGMA journal_mode = WAL", ()).await;
            let _ = conn.execute("PRAGMA busy_timeout = 5000", ()).await;
        }
        Ok(Self {
            _db: db,
            conn,
            is_remote: remote,
        })
    }

    /// Apply every migration that has not run yet. Returns the names applied on
    /// this call (empty when the schema was already current).
    pub async fn migrate(&self) -> Result<Vec<String>> {
        self.conn
            .execute(
                "CREATE TABLE IF NOT EXISTS schema_migration (
                    name TEXT PRIMARY KEY,
                    applied_at TEXT NOT NULL
                )",
                (),
            )
            .await
            .context("cannot create schema_migration")?;

        let mut rows = self
            .conn
            .query("SELECT name FROM schema_migration", ())
            .await
            .context("cannot read schema_migration")?;
        let mut applied: Vec<String> = Vec::new();
        while let Some(row) = rows.next().await? {
            applied.push(row.get::<String>(0)?);
        }

        let mut newly_applied = Vec::new();
        for (name, sql) in MIGRATIONS {
            if applied.iter().any(|existing| existing == name) {
                continue;
            }
            self.conn
                .execute_batch(sql)
                .await
                .with_context(|| format!("migration {name} failed"))?;
            // `OR IGNORE`, not a bare INSERT: two instances starting at the same
            // time both see the migration as unapplied, both run the (idempotent)
            // DDL, and both then try to record it. The loser of that race would
            // crash the whole process on a `UNIQUE` violation of a row that is
            // already there — a startup that fails for having succeeded.
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO schema_migration (name, applied_at) VALUES (?, ?)",
                    libsql::params![*name, format_ts(now_ts())],
                )
                .await
                .with_context(|| format!("cannot record migration {name}"))?;
            newly_applied.push((*name).to_string());
        }
        Ok(newly_applied)
    }

    /// The single connection every query in this crate uses.
    pub(crate) fn conn(&self) -> &Connection {
        &self.conn
    }

    /// Cheap liveness probe used by `/healthz`.
    pub async fn ping(&self) -> Result<(), StoreError> {
        let mut rows = self.conn.query("SELECT 1", ()).await?;
        let _ = rows.next().await?;
        Ok(())
    }

    pub fn is_remote(&self) -> bool {
        self.is_remote
    }
}

/// A URL this crate treats as a server, not a file.
fn is_remote(url: &str) -> bool {
    ["libsql://", "http://", "https://", "ws://", "wss://"]
        .iter()
        .any(|scheme| url.starts_with(scheme))
}

/// Shared timestamp helpers, so every TEXT column in the schema is written the
/// same way: fixed-width RFC 3339 in UTC, which keeps lexicographic order equal
/// to chronological order in SQL comparisons.
pub fn now_ts() -> DateTime<Utc> {
    Utc::now()
}

pub fn format_ts(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_ts(raw: &str) -> Result<DateTime<Utc>, StoreError> {
    DateTime::parse_from_rfc3339(raw)
        .map(|parsed| parsed.with_timezone(&Utc))
        .map_err(|err| StoreError::Decode(format!("bad timestamp {raw:?}: {err}")))
}

/// Exponential backoff with a hard ceiling, plus bounded jitter. `attempts_used`
/// is the attempt just consumed (1-based), so the first retry waits about
/// `base`.
///
/// The jitter is `[0.8×, 1.0×]` of the exponential delay: without it, every job
/// that failed at the same moment is retried at the same moment, which turns a
/// queue-wide hiccup (a Turso blip, an upstream 503) into a synchronised retry
/// storm that repeats on every backoff step. Shrinking rather than stretching
/// keeps the ceiling meaningful. The floor is 1s (a sub-second floor is not a
/// backoff, it is a spin) and the ceiling is `max`, clamped last so a test-sized
/// `max` still wins over the floor.
///
/// The randomness is `rand::thread_rng()`: the delay only has to be
/// unpredictable to *other* instances, not reproducible.
pub fn backoff_delay(attempts_used: i64, base: Duration, max: Duration) -> Duration {
    use rand::Rng;

    let exponent = attempts_used.saturating_sub(1).clamp(0, 20) as u32;
    let multiplier = 1u64 << exponent;
    let millis = base.as_millis().saturating_mul(multiplier as u128);
    let capped = millis.min(max.as_millis()) as u64;
    let factor = rand::thread_rng().gen_range(JITTER_FLOOR..=1.0_f64);
    let jittered = (capped as f64 * factor) as u64;
    let floored = jittered.max(MIN_BACKOFF.as_millis() as u64);
    let ceiling = (max.as_millis() as u64).max(1);
    Duration::from_millis(floored.min(ceiling).max(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_urls_are_recognised_by_scheme() {
        assert!(is_remote("libsql://example.turso.io"));
        assert!(is_remote("https://example.turso.io"));
        assert!(is_remote("ws://127.0.0.1:8080"));
        assert!(!is_remote("file:./data/core.db"));
        assert!(!is_remote(":memory:"));
        assert!(!is_remote("./data/core.db"));
    }

    #[test]
    fn timestamps_are_fixed_width_and_sort_chronologically() {
        let early = format_ts(parse_ts("2026-01-02T03:04:05.100Z").unwrap());
        let late = format_ts(parse_ts("2026-01-02T03:04:05.900Z").unwrap());
        assert_eq!(early.len(), late.len());
        assert!(early < late, "{early} must sort before {late}");
    }

    /// Migrations run over a **remote** connection in production, and libsql's
    /// statement classifier refuses some SQL a local file database accepts.
    /// Those surface as `UnsupportedStatement` and fail the whole batch — after
    /// the binary has already been replaced, so the service restart-loops on a
    /// migration that only ever passed locally.
    #[test]
    fn migrations_avoid_statements_a_remote_connection_refuses() {
        const REFUSED: &[&str] = &[
            "CREATE TEMP ",
            "CREATE TEMPORARY ",
            "CREATE VIRTUAL TABLE",
            "ATTACH DATABASE",
            "ATTACH '",
            "ATTACH \"",
            "DETACH DATABASE",
        ];
        for (name, sql) in MIGRATIONS {
            // Comments may name a statement; only executable lines matter.
            let executable = sql
                .lines()
                .filter(|line| !line.trim_start().starts_with("--"))
                .collect::<Vec<_>>()
                .join("\n")
                .to_uppercase();
            for refused in REFUSED {
                assert!(
                    !executable.contains(refused),
                    "migration {name} uses `{refused}`; libsql classifies that as \
                     UnsupportedStatement on a remote connection and fails the whole batch"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_local_database_migrates_once_and_is_idempotent() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("core.db");
        let store = Store::open(&format!("file:{}", path.display()), "")
            .await
            .unwrap();

        assert_eq!(
            store.migrate().await.unwrap(),
            vec!["0001_init".to_string(), "0002_indexes".to_string()]
        );
        // Second run applies nothing: the name is the primary key.
        assert!(store.migrate().await.unwrap().is_empty());
        store.ping().await.unwrap();
        assert!(!store.is_remote());
    }

    /// The sweep and the filtered list are only cheap because these indexes
    /// exist, and a typo in the SQL is invisible until a fleet of instances
    /// starts scanning the whole job table. `EXPLAIN QUERY PLAN` is the cheap
    /// way to assert the planner has something to use.
    #[tokio::test]
    async fn the_new_migration_indexes_the_sweep_and_the_filtered_list() {
        async fn query_plan(store: &Store, sql: &str) -> String {
            let mut rows = store.conn().query(sql, ()).await.unwrap();
            let mut text = String::new();
            while let Some(row) = rows.next().await.unwrap() {
                text.push_str(&row.get::<String>(3).unwrap_or_default());
                text.push('\n');
            }
            text
        }

        let dir = tempfile::TempDir::new().unwrap();
        let store = Store::open(&format!("file:{}", dir.path().join("idx.db").display()), "")
            .await
            .unwrap();
        store.migrate().await.unwrap();

        let sweep = query_plan(
            &store,
            "EXPLAIN QUERY PLAN SELECT id FROM job \
             WHERE status = 'sending' AND lease_expires_at < '2026-01-01T00:00:00.000Z'",
        )
        .await;
        assert!(
            sweep.contains("idx_job_status_lease"),
            "the lease sweep lost its index:\n{sweep}"
        );
        let filtered = query_plan(
            &store,
            "EXPLAIN QUERY PLAN SELECT id FROM job \
             WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20",
        )
        .await;
        assert!(
            filtered.contains("idx_job_status_created"),
            "the filtered list lost its index:\n{filtered}"
        );
    }

    /// Jitter must shrink the delay, never stretch it past the ceiling, and
    /// never drop below the 1s floor (a sub-second backoff is a spin loop
    /// dressed as a retry).
    #[test]
    fn backoff_jitter_stays_inside_its_bounds() {
        let base = Duration::from_secs(5);
        let max = Duration::from_secs(60);
        for _ in 0..500 {
            // Attempt 1: 5s × [0.8, 1.0] = 4s…5s.
            let first = backoff_delay(1, base, max);
            assert!(
                first >= Duration::from_secs(4) && first <= Duration::from_secs(5),
                "first retry out of range: {first:?}"
            );
            // Attempt 4 would be 40s exponentially; jitter keeps it in 32s…40s.
            let fourth = backoff_delay(4, base, max);
            assert!(
                fourth >= Duration::from_secs(32) && fourth <= Duration::from_secs(40),
                "fourth retry out of range: {fourth:?}"
            );
            // Saturated attempts stay under the 60s ceiling.
            let saturated = backoff_delay(12, base, max);
            assert!(
                saturated >= Duration::from_secs(48) && saturated <= max,
                "saturated retry out of range: {saturated:?}"
            );
        }
        // The floor: a 1ms base would otherwise retry in a tight loop.
        assert!(backoff_delay(1, Duration::from_millis(1), max) >= MIN_BACKOFF);
        // ...but an explicit ceiling below the floor wins, so a test config with
        // `backoff_max = 10ms` still retries in milliseconds.
        assert_eq!(
            backoff_delay(1, Duration::from_millis(1), Duration::from_millis(10)),
            Duration::from_millis(10)
        );
    }
}
