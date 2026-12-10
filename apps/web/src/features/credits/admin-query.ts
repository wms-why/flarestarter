/**
 * The D1 queries behind the admin credits console.
 *
 * Split out of `admin.serverfn.ts` so a workers test can run them against real
 * D1: that module imports `createServerFn` from `@tanstack/react-start`, whose
 * server-entry specifier only exists inside the Vite build. The server fns are
 * thin wrappers around these two functions.
 *
 * Both functions exist because their inlined versions were wrong:
 *
 *   1. `queryAdminCredits` — the search filter references `user.email` /
 *      `user.name`, and only the page query joined `user`. The COUNT ran
 *      without it, so any non-empty `q` threw "no such column: user.email" and
 *      the whole admin page 500'd the moment an operator typed in the box.
 *   2. `applyAdminAdjustment` — a negative delta was routed through
 *      `consumeCredits`, which records `kind: 'consume'`: an admin clawback was
 *      indistinguishable from metered usage in the financial ledger. It goes
 *      through `applyCreditDelta` with the caller's `kind` now, and a clamp to
 *      zero writes no row at all instead of a meaningless `delta: 0` entry.
 */
import { count, desc, eq, or, sql } from 'drizzle-orm'
import type { DB } from '@/db/client'
import { user } from '@/features/auth/auth.schema'
import { creditAccount } from './credits.schema'
import { grantCredits } from './credits.server'

export interface AdminCreditAccountRow {
  userId: string
  email: string
  name: string
  balance: number
  periodKey: string | null
  periodGrant: number
  lifetimePurchased: number
  lifetimeConsumed: number
  createdAt: Date | string
}

export interface AdminCreditLedgerRow {
  id: string
  userId: string
  delta: number
  balanceAfter: number
  kind: string
  ref: string | null
  note: string | null
  createdAt: Date | string
}

/**
 * Page through credit accounts, optionally filtered by a user email/name
 * substring. `page` is 0-based, matching `clampPage` and `getAdminLedger`.
 */
export async function queryAdminCredits(
  db: DB,
  opts: { q?: string; page: number; pageSize: number },
): Promise<{ rows: AdminCreditAccountRow[]; total: number }> {
  // `!` is the LIKE escape character: without escaping, a `%` or `_` typed into
  // the search box would silently become a wildcard.
  const pattern = opts.q ? `%${opts.q.replace(/[%_!]/g, '!$&')}%` : null
  const where = pattern
    ? or(sql`${user.email} LIKE ${pattern} ESCAPE '!'`, sql`${user.name} LIKE ${pattern} ESCAPE '!'`)
    : undefined

  const totalQuery = pattern
    ? db.select({ c: count() }).from(creditAccount).innerJoin(user, eq(user.id, creditAccount.userId)).where(where)
    : db.select({ c: count() }).from(creditAccount)

  const [listed, [{ c: total }]] = await Promise.all([
    db
      .select({
        userId: creditAccount.userId,
        email: user.email,
        name: user.name,
        balance: creditAccount.balance,
        periodKey: creditAccount.periodKey,
        periodGrant: creditAccount.periodGrant,
        lifetimePurchased: creditAccount.lifetimePurchased,
        lifetimeConsumed: creditAccount.lifetimeConsumed,
        createdAt: creditAccount.createdAt,
      })
      .from(creditAccount)
      .innerJoin(user, eq(user.id, creditAccount.userId))
      .where(where)
      .orderBy(desc(creditAccount.balance))
      .limit(opts.pageSize)
      .offset(opts.page * opts.pageSize),
    totalQuery,
  ])

  return { rows: listed, total: Number(total) }
}

/**
 * Apply one manual adjustment. Negative deltas are clamped to the balance (an
 * over-large clawback is a data-entry slip, and the note records what was
 * actually applied); a clamp that lands on 0 returns without writing anything.
 */
export async function applyAdminAdjustment(
  db: DB,
  opts: { userId: string; delta: number; note: string; adminId: string },
  now = Date.now(),
): Promise<void> {
  const rows = await db.select({ balance: creditAccount.balance }).from(creditAccount)
    .where(eq(creditAccount.userId, opts.userId))
  if (rows.length === 0) throw new Error('No credit account for that user.')
  const balance = rows[0].balance

  let delta = opts.delta
  let note = opts.note
  if (delta < 0 && balance + delta < 0) {
    delta = Math.max(-balance, delta)
    note = [opts.note, `clamped from ${opts.delta} to ${delta} (balance would not go below 0)`]
      .filter(Boolean)
      .join(' — ')
  }

  if (delta === 0) return

  await grantCredits(
    db,
    {
      userId: opts.userId,
      delta,
      kind: 'adjust',
      idempotencyKey: `adjust:${opts.adminId}:${crypto.randomUUID()}`,
      ref: opts.adminId,
      note,
    },
    now,
  )
}
