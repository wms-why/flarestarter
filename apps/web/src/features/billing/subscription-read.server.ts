/**
 * Read-only subscription/entitlement query.
 *
 * Extracted from `billing/billing.server.ts` in Phase 4 so the credits slice can
 * ask "what plan is this user on?" **without** importing the whole billing
 * server — which imports credits back (`grantCredits`, `applyCreditDelta`,
 * `creditAccount`). That dynamic `await import('../billing/billing.server')`
 * inside `credits.server.ts` was a runtime cycle: it only worked because the
 * call happened after module initialisation, and it made the two slices
 * impossible to reason about together.
 *
 * Dependency direction is now strictly one-way:
 *
 *     credits → subscription-read → entitlement → credits.core (pure leaf)
 *
 * Nothing in this module writes, and nothing here may import `credits.server`,
 * `credits.serverfn` or `billing.server` — that would rebuild the cycle.
 */
import { eq } from 'drizzle-orm'
import type { DB } from '@/db/client'
import { subscription } from './billing.schema'
import { resolveEntitlement, type Entitlement } from './entitlement'

/** Resolve a user's entitlement from their subscription row (free when absent). */
export async function readEntitlement(db: DB, userId: string): Promise<Entitlement> {
  const rows = await db.select().from(subscription).where(eq(subscription.userId, userId))
  const row = rows[0]
  return resolveEntitlement(
    row
      ? {
          status: row.status,
          plan: row.plan,
          currentPeriodEnd: row.currentPeriodEnd,
          lifetime: row.lifetime,
          paymentFailedAt: row.paymentFailedAt,
          provider: row.provider,
        }
      : null,
  )
}
