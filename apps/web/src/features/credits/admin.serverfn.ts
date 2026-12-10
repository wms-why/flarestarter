/**
 * Credits admin server fns — account listing, ledger inspection and manual
 * adjustments.
 *
 * Every fn declares `.middleware([adminMiddleware, requireFeature('credits')])`:
 * admin role *and* the `CREDITS_ENABLED` switch, 404 for anyone else so the
 * console stays invisible. The order is fixed and is checked by an AST gate —
 * `adminMiddleware` first, because answering "feature off" to a non-admin would
 * confirm that the deployment has a credits system.
 *
 * Written in a separate module so vendor SDKs and `@/lib/env` stay out of any
 * route file that imports these. The D1 work itself lives in `admin-query.ts`
 * (this file imports `createServerFn`, whose server-entry specifier only exists
 * inside the Vite build, so it is not unit-testable against D1; the queries are).
 */
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { count, desc, eq } from 'drizzle-orm'
import { clampPage, clampPageSize } from '@/features/admin/params'
import { adminMiddleware, requireFeature } from '@/server/middleware'
import { creditLedger } from './credits.schema'
import {
  applyAdminAdjustment,
  queryAdminCredits,
  type AdminCreditAccountRow,
  type AdminCreditLedgerRow,
} from './admin-query'

export type { AdminCreditAccountRow, AdminCreditLedgerRow }

/**
 * The gate every handler in this module declares: admin role **and** the
 * `CREDITS_ENABLED` switch.
 *
 * `adminMiddleware` first (a non-admin gets 404 without learning whether this
 * deployment runs credits at all), then `requireFeature('credits')` (the switch
 * is off → the endpoint does not exist). `src/architecture.node.test.ts` checks
 * both the presence and that ordering on every server fn in this file, which is
 * why the middleware is spelled out on each declaration instead of hidden in a
 * local factory.
 *
 * Declared rather than inlined in each handler on purpose: the `/admin/credits`
 * route loader is not a boundary, and a handler that forgot the check would
 * still compile.
 */
export const getAdminCredits = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware, requireFeature('credits')])
  .validator((d: { q?: string; page?: number; pageSize?: number }) => ({
    q: typeof d?.q === 'string' ? d.q.slice(0, 200) : undefined,
    page: clampPage(d?.page),
    pageSize: clampPageSize(d?.pageSize),
  }))
  .handler(async ({ data }): Promise<{ rows: AdminCreditAccountRow[]; total: number }> => {
    const { createDb } = await import('@/db/client')
    const db = createDb((await import('@/lib/env')).env.DB)
    return queryAdminCredits(db, data)
  })

export const getAdminLedger = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware, requireFeature('credits')])
  .validator((d: { userId?: string; page?: number; pageSize?: number }) => ({
    userId: typeof d?.userId === 'string' && d.userId ? d.userId : undefined,
    page: clampPage(d?.page),
    pageSize: clampPageSize(d?.pageSize),
  }))
  .handler(async ({ data }): Promise<{ rows: AdminCreditLedgerRow[]; total: number }> => {
    const { createDb } = await import('@/db/client')
    const db = createDb((await import('@/lib/env')).env.DB)

    const where = data.userId ? eq(creditLedger.userId, data.userId) : undefined
    const [listed, [{ c: total }]] = await Promise.all([
      db
        .select({
          id: creditLedger.id,
          userId: creditLedger.userId,
          delta: creditLedger.delta,
          balanceAfter: creditLedger.balanceAfter,
          kind: creditLedger.kind,
          ref: creditLedger.ref,
          note: creditLedger.note,
          createdAt: creditLedger.createdAt,
        })
        .from(creditLedger)
        .where(where)
        .orderBy(desc(creditLedger.createdAt))
        .limit(data.pageSize)
        .offset(data.page * data.pageSize),
      db.select({ c: count() }).from(creditLedger).where(where),
    ])

    return { rows: listed, total: Number(total) }
  })

/**
 * Manually adjust a user's balance.
 *
 * Deltas are validated before they touch the DB: zero is a no-op with a clear
 * meaning ("you meant to type something"), non-integers and NaN are refused,
 * and a negative delta that would overdraft is clamped to the available
 * balance so the account can never go below zero — the actual applied amount is
 * recorded in the note, which is the auditable truth in the ledger.
 *
 * `applyAdminAdjustment` writes the ledger row with `kind: 'adjust'` (never
 * `'consume'`, which is what routing a clawback through the consume path used to
 * produce) and writes nothing at all when the clamp lands on zero.
 */
export const adjustCredits = createServerFn({ method: 'POST' })
  .middleware([adminMiddleware, requireFeature('credits')])
  // Runtime shape validation, not a type-only passthrough: this endpoint mints
  // ledger rows, so a hand-crafted POST must be rejected before it reaches the
  // DB (`userId` was previously trusted to be a string of any shape).
  .validator(
    z.object({
      userId: z.string().min(1).max(200),
      delta: z.number(),
      note: z.string().max(500).default(''),
    }),
  )
  .handler(async ({ data, context }): Promise<void> => {
    const admin = context.adminUser

    if (!Number.isFinite(data.delta) || !Number.isInteger(data.delta)) {
      throw new Error('Delta must be a whole number of credits.')
    }
    if (data.delta === 0) {
      throw new Error('Delta must be non-zero.')
    }

    const { createDb } = await import('@/db/client')
    const { env } = await import('@/lib/env')
    const db = createDb(env.DB)

    await applyAdminAdjustment(db, { userId: data.userId, delta: data.delta, note: data.note, adminId: admin.id })
  })

// Re-exported for route typing convenience.
export type { AdminCreditAccountRow as CreditsAdminRow }
