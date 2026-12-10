-- Indexes the queue actually reads, added after 0001_init.
--
-- Both are `IF NOT EXISTS`, so re-running this file on a database that already
-- has them is a no-op — a migration is applied once by name, but the statements
-- themselves must still be idempotent because a crashed run may have executed
-- half of them before `schema_migration` was written.
--
-- Everything here must also work over a *remote* libSQL connection: no
-- `CREATE TEMP`, no virtual tables, no `ATTACH`/`DETACH`.
-- `store::tests::migrations_avoid_statements_a_remote_connection_refuses`
-- enforces it, and the failure mode otherwise is a restart loop in production.

-- Lease recovery sweeps `WHERE status = 'sending' AND lease_expires_at < ?`.
-- Without this index that is a full scan of the job table on every sweep, from
-- every instance — the cost grows with the number of *finished* jobs, which is
-- the part of the table that only ever gets bigger.
CREATE INDEX IF NOT EXISTS idx_job_status_lease ON job (status, lease_expires_at);

-- The admin list pages `WHERE status = ? ORDER BY created_at DESC LIMIT ?`, and
-- the unfiltered listing is `ORDER BY created_at DESC`. `idx_job_created` from
-- 0001 only serves the unfiltered case; the filtered one fell back to sorting
-- every row of that status.
CREATE INDEX IF NOT EXISTS idx_job_status_created ON job (status, created_at DESC);
