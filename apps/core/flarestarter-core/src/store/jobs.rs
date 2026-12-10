//! Job queue operations over the `job` table.
//!
//! Concurrency model: every consumer claims rows with one atomic `UPDATE …
//! RETURNING` that flips `pending` to `sending` and stamps a lease. No row can
//! be handed to two consumers, and a consumer that dies mid-handler returns its
//! rows through [`Store::recover_expired_leases`]. Nothing is kept in process
//! memory: state is the row, so a restart (or a second instance) resumes
//! exactly where the queue is.
//!
//! Two invariants worth stating, because both are easy to break by "improving"
//! a query:
//!
//! 1. **Every terminal write is guarded by `status = 'sending' AND attempts = ?`.**
//!    A consumer whose lease expired and was re-claimed by someone else must not
//!    be able to overwrite the newer attempt's result, and the attempt number is
//!    what distinguishes "the same claim" from "the same row".
//! 2. **The claim never selects a row that is out of attempts.** `attempts <
//!    max_attempts` is in the claim filter, so a lease that expires after the
//!    final allowed attempt can only be failed, never requeued forever.

use std::fmt;
use std::time::Duration;

use chrono::{DateTime, Utc};
use libsql::Row;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::{format_ts, now_ts, parse_ts, StoreError};

/// Column order shared by every query that reads a job back. `job_from_row`
/// depends on it; change both together.
const JOB_COLUMNS: &str = "id, kind, reference, status, attempts, max_attempts, payload, \
created_at, updated_at, next_attempt_at, lease_expires_at, last_error, error_code, finished_at";

/// The same list without `payload`, for the list view. See [`list_job_from_row`].
const JOB_COLUMNS_WITHOUT_PAYLOAD: &str = "id, kind, reference, status, attempts, max_attempts, \
created_at, updated_at, next_attempt_at, lease_expires_at, last_error, error_code, finished_at";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Pending,
    Sending,
    Succeeded,
    Failed,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            JobStatus::Pending => "pending",
            JobStatus::Sending => "sending",
            JobStatus::Succeeded => "succeeded",
            JobStatus::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(JobStatus::Pending),
            "sending" => Some(JobStatus::Sending),
            "succeeded" => Some(JobStatus::Succeeded),
            "failed" => Some(JobStatus::Failed),
            _ => None,
        }
    }
}

impl fmt::Display for JobStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One row, as the API and the consumer see it.
#[derive(Debug, Clone, Serialize)]
pub struct Job {
    pub id: String,
    pub kind: String,
    pub reference: Option<String>,
    pub status: JobStatus,
    pub attempts: i64,
    pub max_attempts: i64,
    /// Opaque JSON. `None` for an enqueue without a payload.
    pub payload: Option<Value>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub next_attempt_at: DateTime<Utc>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub error_code: Option<String>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// The write side of a job. Built by the API, never by the consumer.
#[derive(Debug, Clone)]
pub struct NewJob {
    pub id: String,
    pub kind: String,
    pub reference: Option<String>,
    /// Serialised JSON; already validated to be an object/value the API accepted.
    pub payload: Option<String>,
    pub max_attempts: i64,
    pub next_attempt_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AttemptRecord {
    pub id: String,
    pub job_id: String,
    pub attempt: i64,
    pub started_at: DateTime<Utc>,
    pub finished_at: DateTime<Utc>,
    pub outcome: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptOutcome {
    Succeeded,
    TemporaryFailure,
    PermanentFailure,
}

impl AttemptOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            AttemptOutcome::Succeeded => "succeeded",
            AttemptOutcome::TemporaryFailure => "temporary_failure",
            AttemptOutcome::PermanentFailure => "permanent_failure",
        }
    }
}

/// What a lease sweep did: rows with budget left go back to the queue, rows
/// that used their last allowed attempt are failed instead.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct RecoveryOutcome {
    pub requeued: u64,
    pub failed: u64,
}

/// Queue depth by status. Every field is always present (zeros included) so the
/// admin page never has to distinguish "missing" from "0".
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct QueueStats {
    pub pending: i64,
    pub sending: i64,
    pub succeeded: i64,
    pub failed: i64,
}

impl super::Store {
    /// Insert a job. Returns `(job, duplicate)`: a repeated `reference` returns
    /// the row created by the first request instead of queueing a second copy.
    pub async fn enqueue(&self, new: &NewJob) -> Result<(Job, bool), StoreError> {
        if let Some(reference) = &new.reference {
            if let Some(existing) = self.find_by_reference(reference).await? {
                return Ok((existing, true));
            }
        }

        let now = format_ts(now_ts());
        let inserted = self
            .conn()
            .execute(
                "INSERT INTO job (
                    id, kind, reference, status, attempts, max_attempts, payload,
                    created_at, updated_at, next_attempt_at
                 ) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)
                 ON CONFLICT DO NOTHING",
                libsql::params![
                    new.id.clone(),
                    new.kind.clone(),
                    new.reference.clone(),
                    new.max_attempts,
                    new.payload.clone(),
                    now.clone(),
                    now.clone(),
                    format_ts(new.next_attempt_at),
                ],
            )
            .await?;

        // `ON CONFLICT DO NOTHING` covers the race two simultaneous enqueues of
        // the same reference can hit: the loser re-reads the winner's row.
        if inserted == 0 {
            if let Some(reference) = &new.reference {
                if let Some(existing) = self.find_by_reference(reference).await? {
                    return Ok((existing, true));
                }
            }
            return Err(StoreError::Invariant(
                "insert was ignored but no matching reference exists".to_string(),
            ));
        }

        let job = self
            .get(&new.id)
            .await?
            .ok_or_else(|| StoreError::Invariant("inserted row cannot be read back".to_string()))?;
        Ok((job, false))
    }

    pub async fn find_by_reference(&self, reference: &str) -> Result<Option<Job>, StoreError> {
        let mut rows = self
            .conn()
            .query(
                &format!("SELECT {JOB_COLUMNS} FROM job WHERE reference = ?"),
                libsql::params![reference],
            )
            .await?;
        match rows.next().await? {
            Some(row) => Ok(Some(job_from_row(&row)?)),
            None => Ok(None),
        }
    }

    pub async fn get(&self, id: &str) -> Result<Option<Job>, StoreError> {
        let mut rows = self
            .conn()
            .query(
                &format!("SELECT {JOB_COLUMNS} FROM job WHERE id = ?"),
                libsql::params![id],
            )
            .await?;
        match rows.next().await? {
            Some(row) => Ok(Some(job_from_row(&row)?)),
            None => Ok(None),
        }
    }

    /// Atomically claim up to `limit` ready jobs and lease them for `lease`.
    pub async fn claim(&self, limit: i64, lease: Duration) -> Result<Vec<Job>, StoreError> {
        let now = now_ts();
        let now_text = format_ts(now);
        let lease_until = format_ts(now + chrono::Duration::from_std(lease).unwrap_or_default());

        let mut rows = self
            .conn()
            .query(
                &format!(
                    "UPDATE job
                     SET status = 'sending', attempts = attempts + 1,
                         lease_expires_at = ?, updated_at = ?
                     WHERE id IN (
                         SELECT id FROM job
                         WHERE status = 'pending'
                           AND next_attempt_at <= ?
                           AND attempts < max_attempts
                         ORDER BY next_attempt_at ASC, created_at ASC
                         LIMIT ?
                     )
                     RETURNING {JOB_COLUMNS}"
                ),
                libsql::params![lease_until, now_text.clone(), now_text, limit],
            )
            .await?;

        let mut jobs = Vec::new();
        while let Some(row) = rows.next().await? {
            jobs.push(job_from_row(&row)?);
        }
        Ok(jobs)
    }

    /// Return jobs whose lease expired (consumer crashed or was killed) to the
    /// queue. They stay pending and are retried, not failed: the handler may
    /// already have run, which is why a handler must be idempotent.
    ///
    /// A row that had already consumed its last allowed attempt is failed
    /// instead — the claim filter only selects `attempts < max_attempts`, so
    /// putting it back as pending would strand it forever.
    pub async fn recover_expired_leases(&self) -> Result<RecoveryOutcome, StoreError> {
        let now = format_ts(now_ts());
        let failed = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'failed', finished_at = ?, updated_at = ?, lease_expires_at = NULL,
                     error_code = 'lease_expired',
                     last_error = 'consumer lease expired after the final allowed attempt'
                 WHERE status = 'sending' AND lease_expires_at IS NOT NULL
                   AND lease_expires_at < ? AND attempts >= max_attempts",
                libsql::params![now.clone(), now.clone(), now.clone()],
            )
            .await?;
        let requeued = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'pending', lease_expires_at = NULL, updated_at = ?,
                     next_attempt_at = ?, error_code = 'lease_expired',
                     last_error = 'consumer lease expired before the attempt finished'
                 WHERE status = 'sending' AND lease_expires_at IS NOT NULL
                   AND lease_expires_at < ? AND attempts < max_attempts",
                libsql::params![now.clone(), now.clone(), now],
            )
            .await?;
        Ok(RecoveryOutcome { requeued, failed })
    }

    /// Finish a job successfully.
    ///
    /// The guard is `status = 'sending' AND attempts = ?`, not just the status: a
    /// consumer whose lease expired has been re-claimed by someone else, and that
    /// newer attempt owns the row now. Without the attempt number a late write
    /// from the old consumer would land on the new attempt's result — the one bug
    /// a lease is supposed to make impossible.
    pub async fn mark_succeeded(&self, id: &str, attempt: i64) -> Result<bool, StoreError> {
        let now = format_ts(now_ts());
        let updated = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'succeeded', finished_at = ?, updated_at = ?,
                     lease_expires_at = NULL, last_error = NULL, error_code = NULL
                 WHERE id = ? AND status = 'sending' AND attempts = ?",
                libsql::params![now.clone(), now, id, attempt],
            )
            .await?;
        Ok(updated == 1)
    }

    pub async fn mark_retry(
        &self,
        id: &str,
        attempt: i64,
        next_attempt_at: DateTime<Utc>,
        error_code: &str,
        last_error: &str,
    ) -> Result<bool, StoreError> {
        let updated = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'pending', next_attempt_at = ?, updated_at = ?,
                     lease_expires_at = NULL, error_code = ?, last_error = ?
                 WHERE id = ? AND status = 'sending' AND attempts = ?",
                libsql::params![
                    format_ts(next_attempt_at),
                    format_ts(now_ts()),
                    error_code,
                    last_error,
                    id,
                    attempt,
                ],
            )
            .await?;
        Ok(updated == 1)
    }

    pub async fn mark_failed(
        &self,
        id: &str,
        attempt: i64,
        error_code: &str,
        last_error: &str,
    ) -> Result<bool, StoreError> {
        let now = format_ts(now_ts());
        let updated = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'failed', finished_at = ?, updated_at = ?, lease_expires_at = NULL,
                     error_code = ?, last_error = ?
                 WHERE id = ? AND status = 'sending' AND attempts = ?",
                libsql::params![now.clone(), now, error_code, last_error, id, attempt],
            )
            .await?;
        Ok(updated == 1)
    }

    /// Move a failed job back to pending and reset its attempt budget.
    pub async fn requeue(&self, id: &str) -> Result<Option<Job>, StoreError> {
        let now = format_ts(now_ts());
        let updated = self
            .conn()
            .execute(
                "UPDATE job
                 SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ?,
                     lease_expires_at = NULL, finished_at = NULL,
                     last_error = NULL, error_code = NULL
                 WHERE id = ? AND status = 'failed'",
                libsql::params![now.clone(), now, id],
            )
            .await?;
        if updated == 0 {
            return Ok(None);
        }
        self.get(id).await
    }

    /// Newest first. List views blank the payload: a 20-row page of jobs would
    /// otherwise carry 20 opaque blobs nobody on the page renders.
    ///
    /// That is why the `SELECT` omits `payload` entirely instead of reading it
    /// and dropping it: a Turso row travels over the wire, so `SELECT payload`
    /// plus a `serde_json::from_str` per row is pure cost for a value this
    /// function is documented to discard. `get()` and `claim()` still read it —
    /// the consumer needs the payload, and so does the detail view.
    pub async fn list(
        &self,
        status: Option<JobStatus>,
        limit: i64,
    ) -> Result<Vec<Job>, StoreError> {
        let sql = match status {
            Some(_) => format!(
                "SELECT {JOB_COLUMNS_WITHOUT_PAYLOAD} FROM job WHERE status = ? \
                 ORDER BY created_at DESC LIMIT ?"
            ),
            None => format!(
                "SELECT {JOB_COLUMNS_WITHOUT_PAYLOAD} FROM job ORDER BY created_at DESC LIMIT ?"
            ),
        };
        let mut rows = match status {
            Some(status) => {
                self.conn()
                    .query(&sql, libsql::params![status.as_str(), limit])
                    .await?
            }
            None => self.conn().query(&sql, libsql::params![limit]).await?,
        };
        let mut jobs = Vec::new();
        while let Some(row) = rows.next().await? {
            jobs.push(list_job_from_row(&row)?);
        }
        Ok(jobs)
    }

    pub async fn stats(&self) -> Result<QueueStats, StoreError> {
        let mut rows = self
            .conn()
            .query("SELECT status, COUNT(*) FROM job GROUP BY status", ())
            .await?;
        let mut stats = QueueStats::default();
        while let Some(row) = rows.next().await? {
            let status: String = row.get(0)?;
            let count: i64 = row.get(1)?;
            match JobStatus::parse(&status) {
                Some(JobStatus::Pending) => stats.pending = count,
                Some(JobStatus::Sending) => stats.sending = count,
                Some(JobStatus::Succeeded) => stats.succeeded = count,
                Some(JobStatus::Failed) => stats.failed = count,
                None => {}
            }
        }
        Ok(stats)
    }

    pub async fn record_attempt(
        &self,
        job_id: &str,
        attempt: i64,
        started_at: DateTime<Utc>,
        finished_at: DateTime<Utc>,
        outcome: AttemptOutcome,
        detail: Option<&str>,
    ) -> Result<(), StoreError> {
        self.conn()
            .execute(
                "INSERT INTO job_attempt
                    (id, job_id, attempt, started_at, finished_at, outcome, detail)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
                libsql::params![
                    Uuid::now_v7().to_string(),
                    job_id,
                    attempt,
                    format_ts(started_at),
                    format_ts(finished_at),
                    outcome.as_str(),
                    detail,
                ],
            )
            .await?;
        Ok(())
    }

    pub async fn attempts_for(&self, job_id: &str) -> Result<Vec<AttemptRecord>, StoreError> {
        let mut rows = self
            .conn()
            .query(
                "SELECT id, job_id, attempt, started_at, finished_at, outcome, detail
                 FROM job_attempt WHERE job_id = ? ORDER BY attempt ASC, id ASC",
                libsql::params![job_id],
            )
            .await?;
        let mut attempts = Vec::new();
        while let Some(row) = rows.next().await? {
            attempts.push(AttemptRecord {
                id: row.get(0)?,
                job_id: row.get(1)?,
                attempt: row.get(2)?,
                started_at: parse_ts(&row.get::<String>(3)?)?,
                finished_at: parse_ts(&row.get::<String>(4)?)?,
                outcome: row.get(5)?,
                detail: row.get(6)?,
            });
        }
        Ok(attempts)
    }
}

fn job_from_row(row: &Row) -> Result<Job, StoreError> {
    let payload_raw: Option<String> = row.get(6)?;
    let payload = match payload_raw {
        Some(raw) if !raw.trim().is_empty() => Some(
            serde_json::from_str(&raw)
                .map_err(|err| StoreError::Decode(format!("bad payload JSON: {err}")))?,
        ),
        _ => None,
    };
    job_from_columns(row, payload, 7)
}

/// The list shape: `JOB_COLUMNS_WITHOUT_PAYLOAD`, so there is no payload column
/// to read or parse and every column after `max_attempts` sits one place earlier.
/// Kept next to `job_from_row` because both are bound to the constants above;
/// `listing_blanks_the_payload_but_get_keeps_it` fails if the two drift.
fn list_job_from_row(row: &Row) -> Result<Job, StoreError> {
    job_from_columns(row, None, 6)
}

/// Map a row that starts with the shared prefix
/// `id, kind, reference, status, attempts, max_attempts[, payload]`.
/// `created_at_at` is where `created_at` lives: 7 with a payload column, 6 without.
fn job_from_columns(
    row: &Row,
    payload: Option<Value>,
    created_at_at: i32,
) -> Result<Job, StoreError> {
    let status_raw: String = row.get(3)?;
    let status = JobStatus::parse(&status_raw)
        .ok_or_else(|| StoreError::Decode(format!("unknown job status {status_raw:?}")))?;
    Ok(Job {
        id: row.get(0)?,
        kind: row.get(1)?,
        reference: row.get(2)?,
        status,
        attempts: row.get(4)?,
        max_attempts: row.get(5)?,
        payload,
        created_at: parse_ts(&row.get::<String>(created_at_at)?)?,
        updated_at: parse_ts(&row.get::<String>(created_at_at + 1)?)?,
        next_attempt_at: parse_ts(&row.get::<String>(created_at_at + 2)?)?,
        lease_expires_at: row
            .get::<Option<String>>(created_at_at + 3)?
            .map(|raw| parse_ts(&raw))
            .transpose()?,
        last_error: row.get(created_at_at + 4)?,
        error_code: row.get(created_at_at + 5)?,
        finished_at: row
            .get::<Option<String>>(created_at_at + 6)?
            .map(|raw| parse_ts(&raw))
            .transpose()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    async fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::TempDir::new().unwrap();
        let url = format!("file:{}", dir.path().join("jobs.db").display());
        let store = Store::open(&url, "").await.unwrap();
        store.migrate().await.unwrap();
        (dir, store)
    }

    fn new_job(reference: Option<&str>) -> NewJob {
        NewJob {
            id: Uuid::now_v7().to_string(),
            kind: "noop".to_string(),
            reference: reference.map(str::to_string),
            payload: Some(r#"{"n":1}"#.to_string()),
            max_attempts: 3,
            next_attempt_at: now_ts(),
        }
    }

    #[tokio::test]
    async fn a_reference_is_an_idempotency_key() {
        let (_dir, store) = store().await;
        let (first, duplicate) = store.enqueue(&new_job(Some("ref-1"))).await.unwrap();
        assert!(!duplicate);
        let (second, duplicate) = store.enqueue(&new_job(Some("ref-1"))).await.unwrap();
        assert!(duplicate);
        assert_eq!(first.id, second.id);

        // ...and the payload survives the round trip untouched.
        assert_eq!(second.payload.unwrap()["n"], 1);
    }

    #[tokio::test]
    async fn a_claim_is_exclusive_and_counts_the_attempt() {
        let (_dir, store) = store().await;
        store.enqueue(&new_job(None)).await.unwrap();

        let claimed = store.claim(10, Duration::from_secs(60)).await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].status, JobStatus::Sending);
        assert_eq!(claimed[0].attempts, 1);
        assert!(claimed[0].lease_expires_at.is_some());

        // A second consumer gets nothing: the row is leased.
        assert!(store
            .claim(10, Duration::from_secs(60))
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn an_expired_lease_returns_to_the_queue() {
        let (_dir, store) = store().await;
        store.enqueue(&new_job(None)).await.unwrap();
        // Claim with a zero-length lease so it is already expired.
        store.claim(10, Duration::from_millis(0)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;

        let recovered = store.recover_expired_leases().await.unwrap();
        assert_eq!(recovered.requeued, 1);
        assert_eq!(recovered.failed, 0);
        let stats = store.stats().await.unwrap();
        assert_eq!(stats.pending, 1);
    }

    #[tokio::test]
    async fn a_stolen_lease_cannot_overwrite_the_newer_attempt() {
        let (_dir, store) = store().await;
        store.enqueue(&new_job(None)).await.unwrap();
        let first = store.claim(1, Duration::from_millis(0)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
        store.recover_expired_leases().await.unwrap();
        let second = store.claim(1, Duration::from_secs(60)).await.unwrap();
        assert_eq!(second.len(), 1);

        // The first consumer, which no longer holds the lease, is refused: same
        // row, older attempt.
        assert!(!store
            .mark_succeeded(&first[0].id, first[0].attempts)
            .await
            .unwrap());
        assert!(!store
            .mark_failed(&first[0].id, first[0].attempts, "late", "late write")
            .await
            .unwrap());
        // The current holder is not.
        assert!(store
            .mark_succeeded(&second[0].id, second[0].attempts)
            .await
            .unwrap());
        assert_eq!(store.stats().await.unwrap().succeeded, 1);
    }

    #[tokio::test]
    async fn a_requeue_resets_the_attempt_budget() {
        let (_dir, store) = store().await;
        let mut job = new_job(None);
        job.max_attempts = 1;
        store.enqueue(&job).await.unwrap();
        store.claim(1, Duration::from_secs(60)).await.unwrap();
        assert!(store
            .mark_failed(&job.id, 1, "boom", "handler exploded")
            .await
            .unwrap());

        let requeued = store.requeue(&job.id).await.unwrap().unwrap();
        assert_eq!(requeued.status, JobStatus::Pending);
        assert_eq!(requeued.attempts, 0);
        // A job that is not failed cannot be requeued.
        assert!(store.requeue(&job.id).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn listing_blanks_the_payload_but_get_keeps_it() {
        let (_dir, store) = store().await;
        let job = new_job(None);
        store.enqueue(&job).await.unwrap();

        let listed = store.list(None, 10).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].payload.is_none());
        // The other columns must survive the narrower SELECT: an off-by-one in
        // the column map would show up here, not in production.
        assert_eq!(listed[0].id, job.id);
        assert_eq!(listed[0].kind, "noop");
        assert_eq!(listed[0].status, JobStatus::Pending);
        assert_eq!(listed[0].max_attempts, job.max_attempts);
        assert!(listed[0].lease_expires_at.is_none());
        assert_eq!(listed[0].last_error, None);

        // The filtered list uses the same shape.
        let filtered = store.list(Some(JobStatus::Pending), 10).await.unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, job.id);
        assert!(filtered[0].payload.is_none());

        let fetched = store.get(&job.id).await.unwrap().unwrap();
        assert!(fetched.payload.is_some());
        assert_eq!(fetched.id, listed[0].id);
        assert_eq!(fetched.created_at, listed[0].created_at);
    }

    /// `next_attempt_at` is the newest timestamp a claim reads, so listing a
    /// `sending` row exercises the `lease_expires_at` column too.
    #[tokio::test]
    async fn a_listed_sending_job_carries_its_lease() {
        let (_dir, store) = store().await;
        store.enqueue(&new_job(None)).await.unwrap();
        let claimed = store.claim(1, Duration::from_secs(60)).await.unwrap();
        let listed = store.list(Some(JobStatus::Sending), 10).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].attempts, 1);
        assert_eq!(listed[0].lease_expires_at, claimed[0].lease_expires_at);
        assert!(listed[0].lease_expires_at.is_some());
    }

    #[test]
    fn backoff_doubles_then_saturates() {
        use crate::store::backoff_delay;
        let base = Duration::from_secs(5);
        let max = Duration::from_secs(60);
        // Jittered: each step is the exponential delay or up to 20% less, never
        // more, and never below the 1s floor.
        let ranges = [(1u32, 4u64, 5u64), (2, 8, 10), (3, 16, 20), (9, 48, 60)];
        for (attempts, low, high) in ranges {
            let delay = backoff_delay(attempts as i64, base, max);
            assert!(
                delay >= Duration::from_secs(low) && delay <= Duration::from_secs(high),
                "attempt {attempts}: {delay:?} outside {low}s..={high}s"
            );
        }
    }
}
