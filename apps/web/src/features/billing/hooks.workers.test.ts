/** runBillingHooks integration tests — real D1, injected hooks (no real email). */
import { describe, test, expect, beforeAll, vi } from 'vitest'
import { applyMigrations } from '@/db/test-db'
import { env } from 'cloudflare:test'
import { eq } from 'drizzle-orm'
import { createDb } from '@/db/client'
import { billingHooks, runBillingHooks, type BillingHooks } from './hooks'
import { seedUserAndSubscription } from './test-helpers'
import { creditAccount } from '@/features/credits/credits.schema'
import { periodKeyFor } from '@/features/credits/credits.core'
import { seedUser } from '@/features/credits/test-helpers'

// A mail outage is the realistic failure this suite is about: Flowmails is down
// (or misconfigured) while the payment webhook is running.
vi.mock('@/features/email/email.server', () => ({
  sendEmail: async () => {
    throw new Error('flowmails outage')
  },
}))

beforeAll(async () => {
  await applyMigrations(env.DB)
  // `onProActivated` builds an absolute URL for the confirmation email.
  env.BETTER_AUTH_URL = 'https://app.test'
})

describe('runBillingHooks', () => {
  test('activated → calls onProActivated with the resolved user email + via', async () => {
    const db = createDb(env.DB)
    const userId = `hk-${crypto.randomUUID()}`
    await seedUserAndSubscription(db, { userId, email: 'ada@analytical.io', customerId: `cus_hk_${crypto.randomUUID().slice(0, 8)}` })
    const calls: Array<{ email: string; via: string }> = []
    const hooks: BillingHooks = { async onProActivated(ctx, via) { calls.push({ email: ctx.email, via }) } }
    await runBillingHooks(db, { kind: 'activated', userId, via: 'lifetime' }, hooks)
    expect(calls).toEqual([{ email: 'ada@analytical.io', via: 'lifetime' }])
  })

  test('upgraded → calls onPlanUpgraded with the tier pair', async () => {
    const db = createDb(env.DB)
    const userId = `hk-u-${crypto.randomUUID()}`
    await seedUserAndSubscription(db, { userId, email: 'up@billing.io', customerId: `cus_hku_${crypto.randomUUID().slice(0, 8)}`, status: 'active', plan: 'pro' })
    const calls: Array<{ from: string; to: string }> = []
    const hooks: BillingHooks = { async onPlanUpgraded(_ctx, from, to) { calls.push({ from, to }) } }
    await runBillingHooks(db, { kind: 'upgraded', userId, from: 'pro', to: 'enterprise' }, hooks)
    expect(calls).toEqual([{ from: 'pro', to: 'enterprise' }])
  })

  test('deactivated → calls onProDeactivated with the reason', async () => {
    const db = createDb(env.DB)
    const userId = `hk-d-${crypto.randomUUID()}`
    await seedUserAndSubscription(db, { userId, email: 'g@navy.mil', customerId: `cus_hkd_${crypto.randomUUID().slice(0, 8)}` })
    const reasons: string[] = []
    const hooks: BillingHooks = { async onProDeactivated(_ctx, reason) { reasons.push(reason) } }
    await runBillingHooks(db, { kind: 'deactivated', userId, reason: 'refunded' }, hooks)
    expect(reasons).toEqual(['refunded'])
  })

  test('payment_failed → calls onPaymentFailed with the resolved user email', async () => {
    const db = createDb(env.DB)
    const userId = `hk-pf-${crypto.randomUUID()}`
    await seedUserAndSubscription(db, { userId, email: 'pf@billing.io', customerId: `cus_hkpf_${crypto.randomUUID().slice(0, 8)}` })
    const emails: string[] = []
    const hooks: BillingHooks = { async onPaymentFailed(ctx) { emails.push(ctx.email) } }
    await runBillingHooks(db, { kind: 'payment_failed', userId }, hooks)
    expect(emails).toEqual(['pf@billing.io'])
  })

  test('a throwing hook is swallowed (runBillingHooks never rejects)', async () => {
    const db = createDb(env.DB)
    const userId = `hk-e-${crypto.randomUUID()}`
    await seedUserAndSubscription(db, { userId, email: 'x@x.io', customerId: `cus_hke_${crypto.randomUUID().slice(0, 8)}` })
    const hooks: BillingHooks = { async onProActivated() { throw new Error('hook boom') } }
    await expect(runBillingHooks(db, { kind: 'activated', userId, via: 'lifetime' }, hooks)).resolves.toBeUndefined()
  })

  test('unknown user (no email) → hook is skipped, no throw', async () => {
    const db = createDb(env.DB)
    const hooks: BillingHooks = { async onProActivated() { throw new Error('should not be called') } }
    await expect(runBillingHooks(db, { kind: 'activated', userId: 'nonexistent', via: 'lifetime' }, hooks)).resolves.toBeUndefined()
  })
})

describe('the default hooks isolate email from the credit grant', () => {
  test('a mail outage does not cancel the upgrade top-up', async () => {
    const db = createDb(env.DB)
    const userId = `hk-mail-${crypto.randomUUID()}`
    await seedUser(db, userId)
    await db.insert(creditAccount).values({
      userId,
      balance: 100,
      periodKey: periodKeyFor(Date.now()),
      periodGrant: 100,
      lifetimePurchased: 0,
      lifetimeConsumed: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    await seedUserAndSubscription(db, {
      userId,
      email: 'mailoutage@billing.io',
      customerId: `cus_hkm_${crypto.randomUUID().slice(0, 8)}`,
      status: 'active',
      plan: 'pro',
    })

    // `sendEmail` is mocked to throw above. Before the split, that throw aborted
    // the whole hook — the paying customer never got the month's upgrade.
    await expect(
      billingHooks.onProActivated!({ db, userId, email: 'mailoutage@billing.io' }, 'subscription'),
    ).resolves.toBeUndefined()

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(5_000)
    expect(acct[0]?.periodGrant).toBe(5_000)
  })
})
