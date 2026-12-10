/**
 * Admin credits surface — real D1, no server-fn context.
 *
 * The two functions under test are the extracted cores behind
 * `getAdminCredits` / `adjustCredits`, which is where both bugs lived:
 *
 *   1. the search filter referenced `user.email` in the COUNT query without
 *      joining `user`, so a non-empty `q` threw "no such column: user.email";
 *   2. a negative adjustment was routed through `consumeCredits`, so its ledger
 *      row said `kind: 'consume'` (an admin clawback looked like metered usage),
 *      and a clamp to zero still wrote a meaningless 0-delta row.
 */
import { describe, test, expect, beforeAll } from 'vitest'
import { applyMigrations } from '@/db/test-db'
import { env } from 'cloudflare:test'
import { eq } from 'drizzle-orm'
import { createDb } from '@/db/client'
import { creditAccount, creditLedger } from './credits.schema'
import { user } from '@/features/auth/auth.schema'
import { queryAdminCredits, applyAdminAdjustment } from './admin-query'
import { seedCreditUser } from './test-helpers'

beforeAll(async () => {
  await applyMigrations(env.DB)
})

const ledgerOf = async (db: ReturnType<typeof createDb>, userId: string) =>
  db.select().from(creditLedger).where(eq(creditLedger.userId, userId))

describe('queryAdminCredits', () => {
  test('a non-empty q searches on user.email and user.name without crashing the COUNT', async () => {
    const db = createDb(env.DB)
    const tag = crypto.randomUUID().slice(0, 8)
    const emailUser = await seedCreditUser(db, { userId: `adm-mail-${tag}`, balance: 300 })
    const nameUser = await seedCreditUser(db, { userId: `adm-name-${tag}`, balance: 200 })
    await seedCreditUser(db, { userId: `adm-other-${tag}`, balance: 100 })

    // `seedCreditUser` puts the id in the email; give one account a searchable
    // *name* so both LIKE branches are exercised.
    await db.update(user).set({ name: `Searchable-${tag}` }).where(eq(user.id, nameUser.userId))

    const byEmail = await queryAdminCredits(db, { q: `adm-mail-${tag}`, page: 0, pageSize: 20 })
    expect(byEmail.rows.map((r) => r.userId)).toEqual([emailUser.userId])
    expect(byEmail.total).toBe(1)

    const byName = await queryAdminCredits(db, { q: `Searchable-${tag}`, page: 0, pageSize: 20 })
    expect(byName.rows.map((r) => r.userId)).toEqual([nameUser.userId])
    expect(byName.total).toBe(1)

    const byMissing = await queryAdminCredits(db, { q: `nothing-${tag}`, page: 0, pageSize: 20 })
    expect(byMissing.rows).toEqual([])
    expect(byMissing.total).toBe(0)
  })

  test('without a q it lists every account and paginates 0-based', async () => {
    const db = createDb(env.DB)
    const all = await queryAdminCredits(db, { page: 0, pageSize: 1 })
    expect(all.rows).toHaveLength(1)
    const second = await queryAdminCredits(db, { page: 1, pageSize: 1 })
    expect(second.rows[0]?.userId).not.toBe(all.rows[0]?.userId)
  })
})

describe('applyAdminAdjustment', () => {
  test('a negative adjustment keeps kind = adjust (not consume)', async () => {
    const db = createDb(env.DB)
    const userId = `adj-neg-${crypto.randomUUID()}`
    await seedCreditUser(db, { userId, balance: 500 })

    await applyAdminAdjustment(db, { userId, delta: -200, note: 'clawback', adminId: 'admin-1' })

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(300)
    const rows = (await ledgerOf(db, userId)).filter((r) => r.kind === 'adjust' && r.delta === -200)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.ref).toBe('admin-1')
    // The old path recorded `kind: 'consume'`, i.e. an admin action that looked
    // like metered usage in the audit trail.
    const consumed = (await ledgerOf(db, userId)).filter((r) => r.kind === 'consume')
    expect(consumed).toEqual([])
  })

  test('a clamp never overdrafts and records the applied amount', async () => {
    const db = createDb(env.DB)
    const userId = `adj-clamp-${crypto.randomUUID()}`
    await seedCreditUser(db, { userId, balance: 100 })

    await applyAdminAdjustment(db, { userId, delta: -500, note: 'clawback', adminId: 'admin-1' })

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(0)
    const clamped = (await ledgerOf(db, userId)).find((r) => r.kind === 'adjust' && r.delta === -100)
    expect(clamped).toBeDefined()
    expect(clamped?.note).toMatch(/clamped from -500 to -100/)
  })

  test('clamping to zero on an empty account writes no ledger row at all', async () => {
    const db = createDb(env.DB)
    const userId = `adj-zero-${crypto.randomUUID()}`
    await seedCreditUser(db, { userId, balance: 0 })
    const before = await ledgerOf(db, userId)

    await applyAdminAdjustment(db, { userId, delta: -50, note: 'nothing to take', adminId: 'admin-1' })

    const after = await ledgerOf(db, userId)
    // No movement happened, so nothing is recorded — the old code inserted a
    // `delta: 0` row (after routing through consume and mislabelling it).
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id))
    expect(after).toHaveLength(before.length)
  })

  test('an unknown user is refused', async () => {
    const db = createDb(env.DB)
    await expect(
      applyAdminAdjustment(db, { userId: `nobody-${crypto.randomUUID()}`, delta: 10, note: '', adminId: 'a' }),
    ).rejects.toThrow(/No credit account/)
  })
})
