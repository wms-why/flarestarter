//! The job consumer.
//!
//! A worker is a poll loop, not a subscription callback: Turso has no change feed
//! a consumer can rely on, so "subscribing" means claiming rows with a lease and
//! draining them. Several consumers (in one process or many) can share one
//! database; the atomic claim is the only coordination they need.
//!
//! Handler contract, in three lines:
//!
//! - **Idempotent.** A lease that expires mid-handler is reclaimed, so the same
//!   job can run twice. The attempt log makes the duplicate visible.
//! - **Bounded.** The router's 30s timeout does not apply here; a handler that
//!   can run for an hour must renew or shorten its own work, because the lease
//!   round-trips it back to `pending` after `worker.lease_seconds`.
//! - **Quiet.** Payloads are caller data. Log the job id, the kind and the error
//!   code — never the payload.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio::{
    sync::watch,
    task::JoinSet,
    time::{sleep, Instant},
};

use crate::{
    config::WorkerSettings,
    store::{backoff_delay, now_ts, AttemptOutcome, Job, Store, StoreError},
};

/// How long an error message is kept in `job.last_error`. A handler can produce a
/// megabyte of stack trace; the row should stay readable.
const MAX_ERROR_CHARS: usize = 500;

/// What a handler says when it fails, and whether another attempt could help.
#[derive(Debug, Clone)]
pub enum HandlerError {
    /// Worth retrying: a timeout, a 503, a lock held too long.
    Temporary { code: &'static str, message: String },
    /// Never going to work: a malformed payload, a target that does not exist.
    /// Skips the remaining attempt budget instead of burning it in backoff.
    Permanent { code: &'static str, message: String },
}

impl HandlerError {
    pub fn temporary(code: &'static str, message: impl Into<String>) -> Self {
        Self::Temporary {
            code,
            message: message.into(),
        }
    }

    pub fn permanent(code: &'static str, message: impl Into<String>) -> Self {
        Self::Permanent {
            code,
            message: message.into(),
        }
    }

    fn code(&self) -> &'static str {
        match self {
            HandlerError::Temporary { code, .. } | HandlerError::Permanent { code, .. } => code,
        }
    }

    fn message(&self) -> &str {
        match self {
            HandlerError::Temporary { message, .. } | HandlerError::Permanent { message, .. } => {
                message
            }
        }
    }
}

/// One job kind's implementation.
#[async_trait]
pub trait JobHandler: Send + Sync {
    async fn handle(&self, job: &Job) -> Result<(), HandlerError>;
}

/// `kind` → handler. Built once at startup and shared with the API, so an
/// unregistered kind is refused at enqueue time rather than retried for an hour.
#[derive(Default)]
pub struct Registry {
    handlers: HashMap<String, Arc<dyn JobHandler>>,
}

impl std::fmt::Debug for Registry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut kinds: Vec<&str> = self.handlers.keys().map(String::as_str).collect();
        kinds.sort_unstable();
        f.debug_struct("Registry").field("kinds", &kinds).finish()
    }
}

impl Registry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register `kind`. Adding the same kind twice is a programming error, not a
    /// runtime condition: later registrations win, and `main` only registers
    /// built-ins once.
    pub fn with(mut self, kind: impl Into<String>, handler: impl JobHandler + 'static) -> Self {
        self.handlers.insert(kind.into(), Arc::new(handler));
        self
    }

    /// The two handlers that ship with the template.
    ///
    /// `noop` proves the queue works (enqueue → claim → succeed) without doing
    /// anything. `echo` proves *retries* work: with
    /// `{"delay_ms": 100, "fail_until_attempt": 2}` it fails twice and succeeds
    /// on the third attempt, which is exactly the backoff path you want to smoke
    /// test after a deploy.
    pub fn with_builtins() -> Self {
        Self::new()
            .with("noop", NoopHandler)
            .with("echo", EchoHandler)
    }

    pub fn knows(&self, kind: &str) -> bool {
        self.handlers.contains_key(kind)
    }

    pub fn kinds(&self) -> Vec<String> {
        let mut kinds: Vec<String> = self.handlers.keys().cloned().collect();
        kinds.sort();
        kinds
    }

    fn get(&self, kind: &str) -> Option<&Arc<dyn JobHandler>> {
        self.handlers.get(kind)
    }
}

/// Does nothing, successfully. The smallest possible proof that the queue works.
#[derive(Debug)]
pub struct NoopHandler;

#[async_trait]
impl JobHandler for NoopHandler {
    async fn handle(&self, _job: &Job) -> Result<(), HandlerError> {
        Ok(())
    }
}

/// Sleeps and fails on demand, driven by the payload. For smoke tests only.
#[derive(Debug)]
pub struct EchoHandler;

#[async_trait]
impl JobHandler for EchoHandler {
    async fn handle(&self, job: &Job) -> Result<(), HandlerError> {
        let payload = job.payload.as_ref();
        let delay_ms = payload
            .and_then(|value| value.get("delay_ms"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
            .min(5_000);
        if delay_ms > 0 {
            sleep(Duration::from_millis(delay_ms)).await;
        }
        let fail_until = payload
            .and_then(|value| value.get("fail_until_attempt"))
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        if job.attempts <= fail_until {
            return Err(HandlerError::temporary(
                "echo_failure",
                format!("echo job fails on purpose until attempt {fail_until}"),
            ));
        }
        // Only non-sensitive facts: the id, the kind, the attempt number.
        tracing::info!(
            job_id = %job.id,
            kind = %job.kind,
            attempt = job.attempts,
            "echo job handled"
        );
        Ok(())
    }
}

pub struct Worker {
    store: Arc<Store>,
    registry: Arc<Registry>,
    settings: WorkerSettings,
    /// A handler that never returns would hold its lease until it expires and
    /// stall the drain on shutdown until the process is `SIGKILL`ed, so every
    /// handler runs under this cap. Derived from the lease: the cap must be
    /// shorter, or the row is reclaimed while the handler still runs.
    handler_timeout: Duration,
    /// How often `recover_expired_leases` runs. Sweeping on every 500ms idle
    /// poll is ~15.5M remote SQL round-trips a month per idle instance, spent
    /// almost entirely finding nothing.
    lease_recovery_interval: Duration,
    /// When the next sweep is due. `None` means "now": the first tick after
    /// startup always sweeps, because a crash in the previous process left rows
    /// behind that only this sweep will return to the queue.
    next_lease_sweep: Mutex<Option<Instant>>,
}

impl std::fmt::Debug for Worker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Worker")
            .field("settings", &self.settings)
            .field("registry", &self.registry)
            .field("handler_timeout", &self.handler_timeout)
            .field("lease_recovery_interval", &self.lease_recovery_interval)
            .finish_non_exhaustive()
    }
}

/// The default handler cap for a lease. Five seconds of headroom keeps the
/// handler inside the lease with room for the write that follows it; the floor
/// of 1s keeps a pathological `lease_seconds < 5` from producing a zero timeout
/// (which would fail every job instantly).
fn default_handler_timeout(lease: Duration) -> Duration {
    Duration::from_secs(lease.as_secs().saturating_sub(5).max(1))
}

/// The default lease-sweep cadence for a lease: a sixth of it, so a row that
/// expired is picked up in a bounded number of sweeps, clamped to [5s, 30s] so a
/// short lease does not poll constantly and a long one does not leave a crashed
/// consumer's row invisible for minutes.
fn default_lease_recovery_interval(lease: Duration) -> Duration {
    Duration::from_secs((lease.as_secs() / 6).clamp(5, 30))
}

/// What a spawned task needs to write an outcome if it never gets to write one
/// itself (a panic unwinds past `process`). Just identifiers and timestamps:
/// never the payload.
#[derive(Debug, Clone)]
struct Tracked {
    job_id: String,
    kind: String,
    attempt: i64,
    max_attempts: i64,
    started_at: DateTime<Utc>,
}

impl Worker {
    pub fn new(store: Arc<Store>, registry: Arc<Registry>, settings: WorkerSettings) -> Self {
        let handler_timeout = default_handler_timeout(settings.lease);
        let lease_recovery_interval = default_lease_recovery_interval(settings.lease);
        Self {
            store,
            registry,
            settings,
            handler_timeout,
            lease_recovery_interval,
            next_lease_sweep: Mutex::new(None),
        }
    }

    /// Override the per-handler cap. Tests use a short one; a deployment with a
    /// handler that legitimately runs longer than `lease - 5s` should raise
    /// `worker.lease_seconds` instead, because the lease is what protects the
    /// row from a second consumer.
    pub fn with_handler_timeout(mut self, timeout: Duration) -> Self {
        self.handler_timeout = timeout.max(Duration::from_millis(1));
        self
    }

    /// Override the lease-sweep cadence, mainly so a test does not have to wait
    /// 10s to see two sweeps.
    pub fn with_lease_recovery_interval(mut self, interval: Duration) -> Self {
        self.lease_recovery_interval = interval.max(Duration::from_millis(1));
        self
    }

    pub fn handler_timeout(&self) -> Duration {
        self.handler_timeout
    }

    pub fn lease_recovery_interval(&self) -> Duration {
        self.lease_recovery_interval
    }

    /// True when a sweep is due, and schedules the next one. Called once per
    /// tick, so the sweep cadence is independent of the poll cadence.
    fn lease_sweep_due(&self) -> bool {
        let now = Instant::now();
        let mut next = self
            .next_lease_sweep
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match *next {
            Some(at) if now < at => false,
            _ => {
                *next = Some(now + self.lease_recovery_interval);
                true
            }
        }
    }

    /// Run until `shutdown` is set. In-flight handlers finish first: the loop
    /// stops claiming, drains the current batch, then returns.
    pub async fn run(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        tracing::info!(
            batch_size = self.settings.batch_size,
            concurrency = self.settings.concurrency,
            poll_interval_ms = self.settings.poll_interval.as_millis() as u64,
            "job consumer started"
        );

        while !*shutdown.borrow() {
            match self.tick().await {
                Ok(0) => {
                    tokio::select! {
                        _ = shutdown.changed() => break,
                        _ = sleep(self.settings.poll_interval) => {}
                    }
                }
                Ok(claimed) => {
                    tracing::debug!(claimed, "job batch processed");
                }
                Err(err) => {
                    tracing::error!(error = %err, "queue poll failed");
                    tokio::select! {
                        _ = shutdown.changed() => break,
                        _ = sleep(self.settings.poll_interval) => {}
                    }
                }
            }
        }

        tracing::info!("job consumer stopped");
    }

    /// One poll: recover orphaned leases, claim a batch, run it. Returns how many
    /// jobs were claimed, so the caller can tell "more work is waiting" (a full
    /// batch) from "the queue is empty".
    pub async fn tick(self: &Arc<Self>) -> Result<usize, StoreError> {
        // A sweep is a write over the whole `sending` set. Doing it on every
        // 500ms idle poll is ~15.5M remote RPCs a month per idle instance; doing
        // it on a lease-derived cadence finds the same rows.
        if self.lease_sweep_due() {
            let recovered = self.store.recover_expired_leases().await?;
            if recovered.requeued > 0 || recovered.failed > 0 {
                tracing::warn!(
                    requeued = recovered.requeued,
                    failed = recovered.failed,
                    "recovered jobs whose consumer lease expired"
                );
            }
        }

        let jobs = self
            .store
            .claim(self.settings.batch_size, self.settings.lease)
            .await?;
        if jobs.is_empty() {
            return Ok(0);
        }

        let claimed = jobs.len();
        self.run_batch(jobs).await;
        Ok(claimed)
    }

    /// Run `jobs` with at most `concurrency` in flight, refilling a slot the
    /// moment any task finishes.
    ///
    /// This is a rolling window, not `for chunk in jobs.chunks(n)` with a
    /// barrier per chunk: with a barrier, one slow job holds `n - 1` finished
    /// slots idle until it returns, and a batch of one slow and nine fast jobs
    /// takes as long as ten slow ones. The claim already bounds the batch, so a
    /// sliding window costs nothing and removes the head-of-line wait entirely.
    async fn run_batch(self: &Arc<Self>, jobs: Vec<Job>) {
        let concurrency = self.settings.concurrency.max(1);
        let mut tasks: JoinSet<()> = JoinSet::new();
        // `JoinSet` hands back a `task::Id`, and `JoinError` only carries that id
        // — so the row a panic belonged to is looked up here. Identifiers only:
        // a payload must not be cloned into a map that outlives the handler.
        let mut tracked: HashMap<tokio::task::Id, Tracked> = HashMap::new();
        let mut queued = jobs.into_iter();

        let spawn_next =
            |tasks: &mut JoinSet<()>, tracked: &mut HashMap<tokio::task::Id, Tracked>, job: Job| {
                let tracked_job = Tracked {
                    job_id: job.id.clone(),
                    kind: job.kind.clone(),
                    attempt: job.attempts,
                    max_attempts: job.max_attempts,
                    started_at: now_ts(),
                };
                let worker = Arc::clone(self);
                let handle = tasks.spawn(async move { worker.process(job).await });
                tracked.insert(handle.id(), tracked_job);
            };

        for _ in 0..concurrency {
            match queued.next() {
                Some(job) => spawn_next(&mut tasks, &mut tracked, job),
                None => break,
            }
        }

        while let Some(finished) = tasks.join_next_with_id().await {
            match finished {
                Ok((id, ())) => {
                    tracked.remove(&id);
                }
                Err(err) => {
                    let job = tracked.remove(&err.id());
                    match job {
                        // A panic unwound through `process`, so no terminal write
                        // happened: without this the row sits in `sending` for
                        // the whole lease and then runs again with no record of
                        // why. Recording the failure here keeps the attempt log
                        // honest and lets the backoff do its job.
                        Some(job) if err.is_panic() => self.fail_panicked(&job).await,
                        Some(job) => {
                            tracing::warn!(
                                job_id = %job.job_id,
                                "handler task was cancelled before it reported"
                            );
                        }
                        None => tracing::error!(error = %err, "handler task failed"),
                    }
                }
            }
            if let Some(job) = queued.next() {
                spawn_next(&mut tasks, &mut tracked, job);
            }
        }
    }

    /// Record a panicked attempt through the same guarded write a returned
    /// `HandlerError` uses, so the row is retried (or failed, when the budget is
    /// gone) instead of being stranded in `sending`.
    async fn fail_panicked(&self, job: &Tracked) {
        let code = "handler_panic";
        let message = truncate("handler panicked; the backtrace is in the core log");
        tracing::error!(
            job_id = %job.job_id,
            kind = %job.kind,
            attempt = job.attempt,
            "job handler panicked"
        );
        self.fail_attempt(job, code, &message, false).await;
    }

    /// Run one claimed job and write its outcome. Never returns an error: a
    /// failed write is logged, because there is nobody above to handle it — the
    /// lease sweep will pick the row up again.
    async fn process(&self, job: Job) {
        let started_at = now_ts();
        let outcome = match self.registry.get(&job.kind) {
            // The cap is not decoration: a handler stuck on a socket that never
            // answers used to hold its lease and stall shutdown until `SIGKILL`.
            // Timing out turns that into an ordinary temporary failure, which
            // the retry budget already knows how to handle.
            Some(handler) => {
                match tokio::time::timeout(self.handler_timeout, handler.handle(&job)).await {
                    Ok(outcome) => outcome,
                    Err(_) => Err(HandlerError::temporary(
                        "handler_timeout",
                        format!(
                            "handler did not finish within {}s",
                            self.handler_timeout.as_secs()
                        ),
                    )),
                }
            }
            None => Err(HandlerError::permanent(
                "unknown_kind",
                format!("no handler registered for kind {:?}", job.kind),
            )),
        };

        match outcome {
            Ok(()) => {
                match self.store.mark_succeeded(&job.id, job.attempts).await {
                    Ok(true) => {}
                    Ok(false) => tracing::warn!(
                        job_id = %job.id,
                        "handler succeeded but the lease was no longer held"
                    ),
                    Err(err) => {
                        tracing::error!(error = %err, job_id = %job.id, "cannot record success")
                    }
                }
                self.record_attempt(&job, started_at, AttemptOutcome::Succeeded, None)
                    .await;
            }
            Err(err) => {
                let permanent = matches!(err, HandlerError::Permanent { .. });
                let tracked = Tracked {
                    job_id: job.id.clone(),
                    kind: job.kind.clone(),
                    attempt: job.attempts,
                    max_attempts: job.max_attempts,
                    started_at,
                };
                self.fail_attempt(&tracked, err.code(), &truncate(err.message()), permanent)
                    .await;
            }
        }
    }

    /// The one place a failed attempt is written, shared by a returned
    /// `HandlerError`, a timed-out handler and a panicked one: the same guarded
    /// `mark_failed` / `mark_retry` (status **and** attempt number), the same
    /// attempt row. Three copies of this would eventually disagree about which
    /// failure is permanent.
    async fn fail_attempt(
        &self,
        job: &Tracked,
        code: &'static str,
        message: &str,
        permanent: bool,
    ) {
        let exhausted = job.attempt >= job.max_attempts;
        let write = if permanent || exhausted {
            self.store
                .mark_failed(&job.job_id, job.attempt, code, message)
                .await
        } else {
            let delay = backoff_delay(
                job.attempt,
                self.settings.backoff_base,
                self.settings.backoff_max,
            );
            self.store
                .mark_retry(
                    &job.job_id,
                    job.attempt,
                    now_ts() + chrono::Duration::from_std(delay).unwrap_or_default(),
                    code,
                    message,
                )
                .await
        };
        match write {
            Ok(true) => {}
            Ok(false) => tracing::warn!(
                job_id = %job.job_id,
                "handler failed but the lease was no longer held"
            ),
            Err(err) => {
                tracing::error!(error = %err, job_id = %job.job_id, "cannot record failure")
            }
        }
        tracing::warn!(
            job_id = %job.job_id,
            kind = %job.kind,
            attempt = job.attempt,
            code,
            permanent,
            "job attempt failed"
        );
        let outcome = if permanent {
            AttemptOutcome::PermanentFailure
        } else {
            AttemptOutcome::TemporaryFailure
        };
        if let Err(err) = self
            .store
            .record_attempt(
                &job.job_id,
                job.attempt,
                job.started_at,
                now_ts(),
                outcome,
                Some(message),
            )
            .await
        {
            // The attempt log is diagnostics; losing one row must not stop the
            // queue. The job status was already written.
            tracing::error!(error = %err, job_id = %job.job_id, "cannot record attempt");
        }
    }

    async fn record_attempt(
        &self,
        job: &Job,
        started_at: chrono::DateTime<chrono::Utc>,
        outcome: AttemptOutcome,
        detail: Option<&str>,
    ) {
        if let Err(err) = self
            .store
            .record_attempt(&job.id, job.attempts, started_at, now_ts(), outcome, detail)
            .await
        {
            // The attempt log is diagnostics; losing one row must not stop the
            // queue. The job status was already written.
            tracing::error!(error = %err, job_id = %job.id, "cannot record attempt");
        }
    }
}

fn truncate(message: &str) -> String {
    let mut out: String = message.chars().take(MAX_ERROR_CHARS).collect();
    if message.chars().count() > MAX_ERROR_CHARS {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{NewJob, Store};
    use uuid::Uuid;

    async fn store_with_job(
        kind: &str,
        payload: Option<serde_json::Value>,
    ) -> (tempfile::TempDir, Arc<Store>, String) {
        let dir = tempfile::TempDir::new().unwrap();
        let url = format!("file:{}", dir.path().join("worker.db").display());
        let store = Arc::new(Store::open(&url, "").await.unwrap());
        store.migrate().await.unwrap();
        let id = Uuid::now_v7().to_string();
        store
            .enqueue(&NewJob {
                id: id.clone(),
                kind: kind.to_string(),
                reference: None,
                payload: payload.map(|value| value.to_string()),
                max_attempts: 3,
                next_attempt_at: now_ts(),
            })
            .await
            .unwrap();
        (dir, store, id)
    }

    fn settings() -> WorkerSettings {
        WorkerSettings {
            batch_size: 10,
            concurrency: 2,
            poll_interval: Duration::from_millis(10),
            lease: Duration::from_secs(60),
            backoff_base: Duration::from_millis(1),
            // Small on purpose: the 1s floor in `backoff_delay` is overridden by
            // an explicit ceiling, so a retry here is claimable in milliseconds
            // instead of making every backoff test sleep a full second.
            backoff_max: Duration::from_millis(10),
        }
    }

    /// Poll `tick` until the job is no longer pending, or give up. A retry is
    /// scheduled with a real `next_attempt_at`, so the test waits on the queue
    /// the way the consumer does instead of guessing a sleep.
    async fn tick_until_not_pending(store: &Store, worker: &Arc<Worker>, id: &str) {
        for _ in 0..100 {
            worker.tick().await.unwrap();
            let job = store.get(id).await.unwrap().unwrap();
            if job.status != crate::store::JobStatus::Pending {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("job {id} stayed pending for 2s");
    }

    /// A handler that blocks forever: the only way a job leaves `sending` is the
    /// per-handler timeout.
    #[derive(Debug)]
    struct HangingHandler;

    #[async_trait]
    impl JobHandler for HangingHandler {
        async fn handle(&self, _job: &Job) -> Result<(), HandlerError> {
            std::future::pending::<()>().await;
            Ok(())
        }
    }

    /// A handler that parks until the test releases it, so the test can look at
    /// the queue while one slot is still busy.
    #[derive(Debug)]
    struct GatedHandler {
        started: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }

    #[async_trait]
    impl JobHandler for GatedHandler {
        async fn handle(&self, _job: &Job) -> Result<(), HandlerError> {
            self.started.notify_one();
            self.release.notified().await;
            Ok(())
        }
    }

    #[derive(Debug)]
    struct PanickingHandler;

    #[async_trait]
    impl JobHandler for PanickingHandler {
        async fn handle(&self, _job: &Job) -> Result<(), HandlerError> {
            panic!("handler exploded on purpose");
        }
    }

    #[tokio::test]
    async fn a_noop_job_succeeds_and_logs_its_attempt() {
        let (_dir, store, id) = store_with_job("noop", None).await;
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(Registry::with_builtins()),
            settings(),
        ));
        assert_eq!(worker.tick().await.unwrap(), 1);

        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Succeeded);
        let attempts = store.attempts_for(&id).await.unwrap();
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].outcome, "succeeded");
    }

    #[tokio::test]
    async fn an_echo_job_backs_off_then_succeeds() {
        let (_dir, store, id) =
            store_with_job("echo", Some(serde_json::json!({ "fail_until_attempt": 2 }))).await;
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(Registry::with_builtins()),
            settings(),
        ));

        worker.tick().await.unwrap();
        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Pending);
        assert_eq!(job.error_code.as_deref(), Some("echo_failure"));
        assert_eq!(
            store.attempts_for(&id).await.unwrap()[0].outcome,
            "temporary_failure"
        );

        // Third attempt is allowed through. The retry waits for the recorded
        // `next_attempt_at` (jittered backoff, clamped by backoff_max), so poll
        // rather than sleep a fixed amount.
        tick_until_not_pending(&store, &worker, &id).await;
        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Succeeded);
        assert!(job.last_error.is_none());
        assert_eq!(store.attempts_for(&id).await.unwrap().len(), 3);
    }

    /// The failure that used to be indistinguishable from a healthy long job:
    /// a handler that never returns. Without the timeout the row stays `sending`
    /// for the full lease and shutdown waits for it.
    #[tokio::test]
    async fn a_hung_handler_times_out_into_a_temporary_failure() {
        let (_dir, store, id) = store_with_job("hang", None).await;
        let worker = Arc::new(
            Worker::new(
                Arc::clone(&store),
                Arc::new(Registry::new().with("hang", HangingHandler)),
                settings(),
            )
            .with_handler_timeout(Duration::from_millis(20)),
        );
        // The tick must return on its own; a hang here fails the test by timeout.
        assert_eq!(worker.tick().await.unwrap(), 1);

        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Pending);
        assert_eq!(job.error_code.as_deref(), Some("handler_timeout"));
        assert_eq!(job.attempts, 1);
        let attempts = store.attempts_for(&id).await.unwrap();
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].outcome, "temporary_failure");
        assert!(
            attempts[0]
                .detail
                .as_deref()
                .unwrap_or_default()
                .contains("did not finish"),
            "{:?}",
            attempts[0].detail
        );
    }

    /// A panic unwinds through the handler, so no terminal write happens inside
    /// it. The worker has to catch the `JoinError` and write the failure itself,
    /// or the row sits in `sending` until the lease expires with no attempt row.
    #[tokio::test]
    async fn a_panicking_handler_is_recorded_and_retried() {
        let (_dir, store, id) = store_with_job("boom", None).await;
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(Registry::new().with("boom", PanickingHandler)),
            settings(),
        ));
        assert_eq!(worker.tick().await.unwrap(), 1);

        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Pending);
        assert_eq!(job.error_code.as_deref(), Some("handler_panic"));
        assert_eq!(job.attempts, 1);
        let attempts = store.attempts_for(&id).await.unwrap();
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].outcome, "temporary_failure");
    }

    /// A panicking handler on its last allowed attempt must be failed, not
    /// requeued forever: the attempt number is the guard, and it is the one the
    /// panicked task was claimed with.
    #[tokio::test]
    async fn a_panic_on_the_final_attempt_fails_the_job() {
        let (_dir, store, id) = store_with_job("boom", None).await;
        // Burn the budget: three attempts, three panics.
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(Registry::new().with("boom", PanickingHandler)),
            settings(),
        ));
        for _ in 0..3 {
            tick_until_not_pending(&store, &worker, &id).await;
            if store.get(&id).await.unwrap().unwrap().status == crate::store::JobStatus::Failed {
                break;
            }
        }
        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Failed);
        assert_eq!(job.error_code.as_deref(), Some("handler_panic"));
        assert_eq!(job.attempts, 3);
    }

    /// One slow job must not hold the other slots: with three jobs and
    /// concurrency 2, both fast jobs finish while the slow one is still running.
    /// A `chunks(concurrency)` barrier would make the third job wait for the
    /// slow one, which is exactly the head-of-line blocking this replaced.
    #[tokio::test]
    async fn a_slow_job_does_not_hold_the_other_slots() {
        let (_dir, store, slow_id) = store_with_job("slow", None).await;
        for _ in 0..2 {
            store
                .enqueue(&NewJob {
                    id: Uuid::now_v7().to_string(),
                    kind: "fast".to_string(),
                    reference: None,
                    payload: None,
                    max_attempts: 3,
                    next_attempt_at: now_ts(),
                })
                .await
                .unwrap();
        }

        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let registry = Registry::new()
            .with(
                "slow",
                GatedHandler {
                    started: Arc::clone(&started),
                    release: Arc::clone(&release),
                },
            )
            .with("fast", NoopHandler);
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(registry),
            WorkerSettings {
                batch_size: 3,
                concurrency: 2,
                ..settings()
            },
        ));

        let running = tokio::spawn({
            let worker = Arc::clone(&worker);
            async move { worker.tick().await }
        });

        // The slow job holds one of the two slots from here on.
        started.notified().await;
        for _ in 0..200 {
            if store.stats().await.unwrap().succeeded == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let midway = store.stats().await.unwrap();
        assert_eq!(
            midway.succeeded, 2,
            "the fast jobs waited for the slow slot: {midway:?}"
        );
        assert_eq!(midway.sending, 1, "the slow job should still be running");

        release.notify_one();
        assert_eq!(running.await.unwrap().unwrap(), 3);
        let slow = store.get(&slow_id).await.unwrap().unwrap();
        assert_eq!(slow.status, crate::store::JobStatus::Succeeded);
    }

    /// Lease recovery is on a cadence, not on every idle poll: sweeping 2×/s is
    /// ~15.5M remote SQL round-trips a month per idle instance, and the rows it
    /// finds are the same rows a 30s cadence finds.
    #[tokio::test]
    async fn lease_recovery_is_throttled_and_runs_once_at_startup() {
        let settings = settings();
        assert_eq!(
            default_lease_recovery_interval(Duration::from_secs(60)),
            Duration::from_secs(10)
        );
        // Clamped at both ends: 5s floor for a tiny lease, 30s ceiling for a 10
        // minute one.
        assert_eq!(
            default_lease_recovery_interval(Duration::from_secs(1)),
            Duration::from_secs(5)
        );
        assert_eq!(
            default_lease_recovery_interval(Duration::from_secs(600)),
            Duration::from_secs(30)
        );

        let dir = tempfile::TempDir::new().unwrap();
        let url = format!("file:{}", dir.path().join("sweep.db").display());
        let store = Arc::new(Store::open(&url, "").await.unwrap());
        let worker = Worker::new(store, Arc::new(Registry::with_builtins()), settings.clone())
            .with_lease_recovery_interval(Duration::from_millis(40));

        // First tick after startup always sweeps...
        assert!(worker.lease_sweep_due());
        // ...then nothing until the interval elapses.
        assert!(!worker.lease_sweep_due());
        std::thread::sleep(Duration::from_millis(60));
        assert!(worker.lease_sweep_due());
        assert!(!worker.lease_sweep_due());
    }

    #[tokio::test]
    async fn an_unregistered_kind_fails_permanently() {
        let (_dir, store, id) = store_with_job("nope", None).await;
        let worker = Arc::new(Worker::new(
            Arc::clone(&store),
            Arc::new(Registry::with_builtins()),
            settings(),
        ));
        worker.tick().await.unwrap();

        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Failed);
        assert_eq!(job.error_code.as_deref(), Some("unknown_kind"));
        // A permanent failure burns no retries: one attempt, not three.
        assert_eq!(job.attempts, 1);
        assert_eq!(
            store.attempts_for(&id).await.unwrap()[0].outcome,
            "permanent_failure"
        );
    }

    #[test]
    fn registries_expose_their_kinds() {
        let registry = Registry::with_builtins();
        assert!(registry.knows("noop"));
        assert!(registry.knows("echo"));
        assert!(!registry.knows("absent"));
        assert_eq!(
            registry.kinds(),
            vec!["echo".to_string(), "noop".to_string()]
        );
    }

    #[test]
    fn long_errors_are_truncated() {
        let long = "x".repeat(MAX_ERROR_CHARS + 50);
        let out = truncate(&long);
        assert_eq!(out.chars().count(), MAX_ERROR_CHARS + 1);
        assert!(out.ends_with('…'));
    }
}
