/**
 * Test helpers for billing workers integration tests.
 *
 * Schema is NOT here: every workers test bootstraps from the real migrations
 * with `applyMigrations(env.DB)` (`src/db/test-db.ts`). Hand-written DDL drifted,
 * so `src/architecture.node.test.ts` forbids it.
 *
 * Provides `seedUserAndSubscription` (a user row + subscription row).
 */
import type { DB } from '@/db/client'
import type { ProviderId } from './providers/catalog'
import { subscription } from './billing.schema'

// ---------------------------------------------------------------------------
// seedUserAndSubscription
// ---------------------------------------------------------------------------
export interface SeedOptions {
  userId: string
  email?: string
  customerId: string
  status?: string
  plan?: string
  subscriptionId?: string
  priceId?: string
  lifetime?: boolean
  lifetimePaymentRef?: string
  provider?: ProviderId
}

export async function seedUserAndSubscription(
  db: DB,
  opts: SeedOptions,
): Promise<{ userId: string; subscriptionRowId: string }> {
  const {
    userId,
    email = `${userId}@test.example`,
    customerId,
    status = 'none',
    plan = 'free',
    subscriptionId,
    priceId,
    lifetime = false,
    lifetimePaymentRef,
    provider = 'dodo',
  } = opts

  const now = Date.now()
  const subscriptionRowId = crypto.randomUUID()

  // Insert user via the raw D1 client (db.$client is the D1Database instance)
  const d1 = (db as unknown as { $client: D1Database }).$client
  await d1
    .prepare(
      `INSERT OR IGNORE INTO "user" ("id","name","email","email_verified","created_at","updated_at")
       VALUES (?,?,?,0,?,?)`,
    )
    .bind(userId, userId, email, now, now)
    .run()

  await db.insert(subscription).values({
    id: subscriptionRowId,
    userId,
    provider,
    customerId,
    subscriptionId: subscriptionId ?? undefined,
    status,
    plan: plan as 'free' | 'pro',
    priceId: priceId ?? undefined,
    cancelAtPeriodEnd: false,
    lifetime,
    lifetimePaymentRef: lifetimePaymentRef ?? undefined,
    createdAt: new Date(now),
    updatedAt: new Date(now),
  })

  return { userId, subscriptionRowId }
}
