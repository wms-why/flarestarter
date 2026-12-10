/**
 * Test helpers for credits workers integration tests.
 *
 * Schema is NOT here: every workers test bootstraps from the real migrations
 * with `applyMigrations(env.DB)` (`src/db/test-db.ts`). Hand-written DDL drifted,
 * so `src/architecture.node.test.ts` forbids it.
 *
 * Provides `seedUser` (a bare user row) and `seedCreditUser` (user +
 * credit_account).
 */
import type { DB } from '@/db/client'
import { rawD1 } from '@/db/raw'
import { creditAccount, creditLedger } from './credits.schema'

// ---------------------------------------------------------------------------
// seedUser
// ---------------------------------------------------------------------------
export async function seedUser(db: DB, userId: string, role?: string | null): Promise<void> {
  const d1 = rawD1(db)
  await d1
    .prepare(
      `INSERT OR IGNORE INTO "user" ("id","name","email","email_verified","created_at","updated_at","role")
       VALUES (?,?,?,0,?,?,?)`,
    )
    .bind(userId, userId, `${userId}@test.example`, Date.now(), Date.now(), role ?? null)
    .run()
}

// ---------------------------------------------------------------------------
// seedCreditUser
// ---------------------------------------------------------------------------
export interface SeedCreditUserOptions {
  userId: string
  balance?: number
  periodKey?: string | null
  periodGrant?: number
  role?: string | null
}

export async function seedCreditUser(
  db: DB,
  opts: SeedCreditUserOptions,
): Promise<{ userId: string }> {
  const {
    userId,
    balance = 0,
    periodKey = null,
    periodGrant = 0,
    role = null,
  } = opts

  await seedUser(db, userId, role)

  const now = Date.now()
  await db.insert(creditAccount).values({
    userId,
    balance,
    periodKey: periodKey ?? undefined,
    periodGrant,
    lifetimePurchased: 0,
    lifetimeConsumed: 0,
    createdAt: new Date(now),
    updatedAt: new Date(now),
  })

  // Write the initial balance as a ledger row so the ledger is the source of
  // truth (reconcileAccount recomputes balance from the ledger).
  await db.insert(creditLedger).values({
    id: crypto.randomUUID(),
    userId,
    delta: balance,
    balanceAfter: balance,
    kind: 'adjust',
    idempotencyKey: `seed:${userId}:initial`,
    ref: null,
    note: 'initial seed balance',
    createdAt: new Date(now),
  })

  return { userId }
}
