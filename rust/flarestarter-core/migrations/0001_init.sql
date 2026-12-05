-- The job queue and the object index, both in Turso (libSQL).
--
-- The database is the queue. The HTTP API only inserts a `job` row; a consumer
-- claims it with an atomic `UPDATE … RETURNING` that flips `pending` to
-- `sending` and stamps a lease. A consumer that dies mid-handler returns its
-- rows through the lease sweep, so several core instances can share one
-- database without a broker.
--
-- Status lifecycle:
--   pending -> sending -> succeeded
--                      -> pending   (temporary failure, backoff via next_attempt_at)
--                      -> failed    (permanent failure or retries exhausted)
-- `POST /api/v1/jobs/{id}/requeue` moves a failed row back to pending.
--
-- Every statement here must also work over a *remote* libSQL connection: no
-- `CREATE TEMP`, no virtual tables, no `ATTACH` (libsql classifies those as
-- UnsupportedStatement and fails the whole batch, after the binary has already
-- been replaced — the service then restart-loops). `store::tests` enforces it.

CREATE TABLE IF NOT EXISTS job (
    id                TEXT PRIMARY KEY,
    -- Handler name registered in `worker::Registry` (`noop`, `echo`, …).
    kind              TEXT NOT NULL,
    -- Caller idempotency key. Unique when present, so a retried HTTP request
    -- returns the original job instead of queueing a second copy.
    reference         TEXT,
    status            TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'succeeded', 'failed')),
    attempts          INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL,
    -- Opaque JSON; this process never interprets it.
    payload           TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    next_attempt_at   TEXT NOT NULL,
    -- Set while a consumer holds the row. NULL for anything not in `sending`.
    lease_expires_at  TEXT,
    last_error        TEXT,
    error_code        TEXT,
    finished_at       TEXT
);

-- Partial index: `reference` is optional, and only the rows that have one need
-- to be findable by it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_job_reference
    ON job (reference) WHERE reference IS NOT NULL;

-- The claim query filters on (status, next_attempt_at) and orders by the same
-- pair, so one composite index serves both halves.
CREATE INDEX IF NOT EXISTS idx_job_ready ON job (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_job_created ON job (created_at);

-- One row per attempt. Kept out of `job` so the queue row stays small and the
-- history can be pruned independently.
CREATE TABLE IF NOT EXISTS job_attempt (
    id           TEXT PRIMARY KEY,
    job_id       TEXT NOT NULL,
    attempt      INTEGER NOT NULL,
    started_at   TEXT NOT NULL,
    finished_at  TEXT NOT NULL,
    -- succeeded | temporary_failure | permanent_failure
    outcome      TEXT NOT NULL,
    detail       TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_attempt_job ON job_attempt (job_id, attempt);

-- Metadata for every object the core has written to R2. R2 remains the source
-- of truth for the bytes; this table is the index the Worker lists and the
-- cleanup path prunes, so listing never has to walk a bucket.
CREATE TABLE IF NOT EXISTS object (
    key           TEXT PRIMARY KEY,
    content_type  TEXT NOT NULL,
    size          INTEGER NOT NULL,
    sha256        TEXT NOT NULL,
    created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_object_created ON object (created_at);
