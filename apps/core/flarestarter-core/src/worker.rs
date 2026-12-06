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

use std::{collections::HashMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use tokio::{sync::watch, task::JoinSet, time::sleep};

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
}

impl std::fmt::Debug for Worker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Worker")
            .field("settings", &self.settings)
            .field("registry", &self.registry)
            .finish_non_exhaustive()
    }
}

impl Worker {
    pub fn new(store: Arc<Store>, registry: Arc<Registry>, settings: WorkerSettings) -> Self {
        Self {
            store,
            registry,
            settings,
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
        let recovered = self.store.recover_expired_leases().await?;
        if recovered.requeued > 0 || recovered.failed > 0 {
            tracing::warn!(
                requeued = recovered.requeued,
                failed = recovered.failed,
                "recovered jobs whose consumer lease expired"
            );
        }

        let jobs = self
            .store
            .claim(self.settings.batch_size, self.settings.lease)
            .await?;
        if jobs.is_empty() {
            return Ok(0);
        }

        let claimed = jobs.len();
        for chunk in jobs.chunks(self.settings.concurrency.max(1)) {
            let mut tasks = JoinSet::new();
            for job in chunk.iter().cloned() {
                let worker = Arc::clone(self);
                tasks.spawn(async move { worker.process(job).await });
            }
            while let Some(result) = tasks.join_next().await {
                if let Err(err) = result {
                    tracing::error!(error = %err, "handler task panicked");
                }
            }
        }
        Ok(claimed)
    }

    /// Run one claimed job and write its outcome. Never returns an error: a
    /// failed write is logged, because there is nobody above to handle it — the
    /// lease sweep will pick the row up again.
    async fn process(&self, job: Job) {
        let started_at = now_ts();
        let outcome = match self.registry.get(&job.kind) {
            Some(handler) => handler.handle(&job).await,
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
                let code = err.code();
                let message = truncate(err.message());
                let permanent = matches!(err, HandlerError::Permanent { .. });
                let exhausted = job.attempts >= job.max_attempts;
                let write = if permanent || exhausted {
                    self.store
                        .mark_failed(&job.id, job.attempts, code, &message)
                        .await
                } else {
                    let delay = backoff_delay(
                        job.attempts,
                        self.settings.backoff_base,
                        self.settings.backoff_max,
                    );
                    self.store
                        .mark_retry(
                            &job.id,
                            job.attempts,
                            now_ts() + chrono::Duration::from_std(delay).unwrap_or_default(),
                            code,
                            &message,
                        )
                        .await
                };
                match write {
                    Ok(true) => {}
                    Ok(false) => tracing::warn!(
                        job_id = %job.id,
                        "handler failed but the lease was no longer held"
                    ),
                    Err(err) => {
                        tracing::error!(error = %err, job_id = %job.id, "cannot record failure")
                    }
                }
                tracing::warn!(
                    job_id = %job.id,
                    kind = %job.kind,
                    attempt = job.attempts,
                    code,
                    permanent,
                    "job attempt failed"
                );
                let outcome = if permanent {
                    AttemptOutcome::PermanentFailure
                } else {
                    AttemptOutcome::TemporaryFailure
                };
                self.record_attempt(&job, started_at, outcome, Some(&message))
                    .await;
            }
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
            backoff_max: Duration::from_millis(10),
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

        // Third attempt is allowed through.
        for _ in 0..2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
            worker.tick().await.unwrap();
        }
        let job = store.get(&id).await.unwrap().unwrap();
        assert_eq!(job.status, crate::store::JobStatus::Succeeded);
        assert!(job.last_error.is_none());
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
