import { rawD1 } from '@/db/raw'
import type { DB } from '@/db/client'

/**
 * How long a better-auth `rateLimit` row stays useful. The limiter treats a row
 * as expired once `now - lastRequest` exceeds its (short, ~60s default) window
 * and overwrites it on the next request — so rows older than this are pure cruft
 * and safe to delete. 24h is well beyond any plausible window.
 */
export const RATE_LIMIT_STALE_MS = 24 * 60 * 60 * 1000

/** Webhook 幂等标记的保留期。Stripe 重投窗口最长约 3 天，30 天留足十倍边距；
 *  过期后重复投递已不可能，标记只是死重量。 */
export const WEBHOOK_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Rows removed per DELETE statement.
 *
 * Cleanup used to run one unbounded `DELETE … RETURNING id`, which loaded every
 * deleted id into Worker memory — on a bad day (a bot storm, a year of unused
 * sessions) that is an OOM in the one job that is supposed to be boring. A
 * bounded sub-select keeps each statement's working set fixed.
 */
export const CLEANUP_BATCH_SIZE = 1000

/**
 * Batches per table per run.
 *
 * Bounding the time as well as the memory matters: a cron tick has a CPU/wall
 * budget, and "delete until empty" is unbounded work. Leftover rows are picked
 * up by the next run, which is fine for expired sessions and dead webhook
 * markers.
 */
export const CLEANUP_MAX_BATCHES = 5

export interface CleanupResult {
  sessions: number
  verifications: number
  rateLimits: number
  webhookEvents: number
}

/** One table's delete loop: bounded batches, counted from `meta.changes`. */
async function deleteExpired(
  db: DB,
  table: string,
  primaryKey: string,
  column: string,
  cutoff: number,
  limits: { batchSize: number; maxBatches: number },
): Promise<number> {
  const d1 = rawD1(db)
  let deleted = 0
  for (let batch = 0; batch < limits.maxBatches; batch++) {
    // Identifiers are code constants (never user input), so interpolating them
    // is safe; the cutoff — the only value — is bound.
    const result = await d1
      .prepare(
        `DELETE FROM "${table}" WHERE "${primaryKey}" IN (` +
          `SELECT "${primaryKey}" FROM "${table}" WHERE "${column}" < ? LIMIT ${Math.max(1, Math.floor(limits.batchSize))})`,
      )
      .bind(cutoff)
      .run()
    const changes = result.meta?.changes ?? 0
    deleted += changes
    // A short batch means the table is drained; stop.
    if (changes < limits.batchSize) break
  }
  return deleted
}

/**
 * Delete expired auth rows (and stale webhook idempotency markers). Idempotent
 * and safe to run on a schedule (CF Cron). Reference implementation for
 * "scheduled work on Cloudflare" — extend with your own periodic tasks. `now`
 * is injected for testability.
 *
 * Nothing is read back into the Worker: counts come from `meta.changes`, so the
 * memory cost of a run is one batch of row ids inside D1, not in the isolate.
 */
export async function runCleanup(
  db: DB,
  now: number,
  /** Batch bounds; overridable so a test can prove the cap with a handful of rows. */
  limits: { batchSize: number; maxBatches: number } = {
    batchSize: CLEANUP_BATCH_SIZE,
    maxBatches: CLEANUP_MAX_BATCHES,
  },
): Promise<CleanupResult> {
  const sessions = await deleteExpired(db, 'session', 'id', 'expires_at', now, limits)
  const verifications = await deleteExpired(db, 'verification', 'id', 'expires_at', now, limits)
  const rateLimits = await deleteExpired(db, 'rateLimit', 'id', 'last_request', now - RATE_LIMIT_STALE_MS, limits)
  const webhookEvents = await deleteExpired(
    db,
    'processed_webhook_events',
    'event_id',
    'processed_at',
    now - WEBHOOK_EVENT_RETENTION_MS,
    limits,
  )

  return { sessions, verifications, rateLimits, webhookEvents }
}
