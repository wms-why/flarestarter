/**
 * The bootstrap itself has to be tested: every other workers test trusts it, so a
 * broken glob or a mis-split statement would look like ten unrelated failures.
 */
import { describe, test, expect, beforeAll } from 'vitest'
import { env } from 'cloudflare:test'
import { applyMigrations, resetTestDb } from './test-db'

/** Every table the generated migrations create, in `drizzle/`. */
const EXPECTED_TABLES = [
  'account',
  'credit_account',
  'credit_ledger',
  'processed_webhook_events',
  'rateLimit',
  'session',
  'subscription',
  'user',
  'verification',
]

async function tableNames(d1: D1Database): Promise<string[]> {
  const { results } = await d1
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .all<{ name: string }>()
  return results.map((row) => row.name)
}

beforeAll(async () => {
  await applyMigrations(env.DB)
})

describe('applyMigrations', () => {
  test('creates every table the migrations declare', async () => {
    expect(await tableNames(env.DB)).toEqual(EXPECTED_TABLES)
  })

  test('columns come from the migration, not a copy (admin plugin + credits)', async () => {
    const user = await env.DB.prepare('PRAGMA table_info("user")').all<{ name: string }>()
    expect(user.results.map((c) => c.name)).toEqual(
      expect.arrayContaining(['role', 'banned', 'ban_reason', 'ban_expires']),
    )

    const ledger = await env.DB.prepare('PRAGMA table_info("credit_ledger")').all<{ name: string }>()
    expect(ledger.results.map((c) => c.name)).toEqual(
      expect.arrayContaining(['idempotency_key', 'delta', 'kind', 'ref']),
    )
  })

  test('is idempotent within a test file', async () => {
    // Would throw "table user already exists" if the guard were missing.
    await applyMigrations(env.DB)
    expect(await tableNames(env.DB)).toEqual(EXPECTED_TABLES)
  })

  test('accepts a row through the real constraints', async () => {
    const now = Date.now()
    await env.DB.prepare(
      'INSERT INTO "user" ("id","name","email","email_verified","created_at","updated_at") VALUES (?,?,?,0,?,?)',
    )
      .bind('u-probe', 'Probe', 'probe@test.example', now, now)
      .run()
    const row = await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
      .bind('u-probe')
      .first<{ email: string }>()
    expect(row?.email).toBe('probe@test.example')
  })

  test('the hot-path indexes the migration declares exist', async () => {
    // Every one of these backs a query the app actually runs: expiry sweeps in
    // `runCleanup`, the stale-webhook-claim sweep, the monthly-grant scan and
    // the ledger's newest-first page. A re-squashed migration that drops one is
    // invisible until a table grows, so pin them here.
    const { results } = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>()
    expect(results.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'session_expires_at_idx',
        'verification_expires_at_idx',
        'rateLimit_last_request_idx',
        'processed_webhook_events_processed_at_idx',
        'credit_account_period_key_idx',
        'credit_account_balance_idx',
        'credit_ledger_created_at_idx',
      ]),
    )
  })

  test('credit_ledger.user_id is deliberately NOT a foreign key', async () => {
    // The ledger is a financial audit trail: it must survive user deletion so a
    // post-deletion refund/chargeback can still be reconciled, and a cascade
    // would also make `deleteUser` fail once any row exists.
    const fks = await env.DB.prepare('PRAGMA foreign_key_list("credit_ledger")').all()
    expect(fks.results).toEqual([])
  })
})

describe('resetTestDb', () => {
  test('drops the rows and re-applies the same schema', async () => {
    await resetTestDb(env.DB)
    expect(await tableNames(env.DB)).toEqual(EXPECTED_TABLES)
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM "user"').first<{ n: number }>()
    expect(row?.n).toBe(0)
  })
})
