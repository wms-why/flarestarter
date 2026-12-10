/**
 * Credits ↔ billing integration tests (workers pool, real D1).
 *
 * Covers the seam between the two slices:
 *   1. `credits.purchased` through `handleWebhook` credits a user with no
 *      subscription row exactly once across duplicate event ids.
 *   2. A refund of that purchase claws the credits back, clamping at zero when
 *      some were already spent.
 *   3. A refund for a lifetime-only subscriber still takes the lifetime path and
 *      touches no credit ledger rows.
 *   4. `startCreditCheckout` returns the provider session URL and writes no
 *      subscription row.
 */
import { describe, test, expect, beforeAll } from 'vitest'
import { applyMigrations } from '@/db/test-db'
import { env } from 'cloudflare:test'
import { eq } from 'drizzle-orm'
import { createDb, type DB } from '@/db/client'
import { subscription } from './billing.schema'
import { creditAccount, creditLedger } from '@/features/credits/credits.schema'
import { handleWebhook, applyDomainEvent, getEntitlementFor, startCreditCheckout, clawBackInBatches } from './billing.server'
import { applyCreditDelta, consumeCredits } from '@/features/credits/credits.server'
import { periodKeyFor } from '@/features/credits/credits.core'
import { seedUserAndSubscription } from './test-helpers'
import { seedUser } from '@/features/credits/test-helpers'
import { creditPacks } from '@/features/credits/credit-packs'
import type { PaymentProvider, CheckoutInput } from './payment'
import type { ProviderId } from './providers/catalog'
import type { DomainEvent } from './entitlement'

// The real migrations, once: they create `user` (with `role`), the billing
// tables and the credits ledger together, so no test-local DDL can drift.
beforeAll(async () => {
  await applyMigrations(env.DB)
  // A configured Stripe so `resolveCreditPack` can resolve the starter pack.
  env.BILLING_PROVIDERS = 'stripe'
  env.STRIPE_SECRET_KEY = 'sk_test'
  env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  // The default hook builds an absolute URL for the confirmation email.
  env.BETTER_AUTH_URL = 'https://app.test'
})

/** `handleWebhook` with the provider id, body and headers filled in. */
function fire(db: DB, event: DomainEvent, now: number, providerId?: ProviderId) {
  return handleWebhook(db, providerId ?? 'stripe', async () => event, 'raw-body', {}, now)
}

describe('1. credits.purchased credits a free user once', () => {
  test('a user with no subscription row gets the pack credits; a duplicate eventId is a no-op', async () => {
    const db = createDb(env.DB)
    const userId = `cr-${crypto.randomUUID()}`
    await seedUser(db, userId) // user row only — no subscription, no credit account
    const now = Date.UTC(2026, 9, 15)
    const paymentRef = `pi_cr_${crypto.randomUUID().slice(0, 8)}`
    const event: DomainEvent = {
      type: 'credits.purchased', eventId: 'evt_cr_1', providerId: 'stripe',
      userId, packId: 'starter', paymentRef,
    }

    expect(await fire(db, event, now)).toBe(200)

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(1_000)
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(ledger).toHaveLength(1)
    expect(ledger[0]?.kind).toBe('purchase')
    expect(ledger[0]?.delta).toBe(1_000)
    expect(ledger[0]?.ref).toBe(paymentRef)

    // Duplicate event id → idempotent, no second grant.
    expect(await fire(db, event, now + 1_000)).toBe(200)
    const acct2 = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct2[0]?.balance).toBe(1_000)
    const ledger2 = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(ledger2).toHaveLength(1)
  })
})

describe('2. refund claws back credits and clamps at zero', () => {
  test('a partially spent purchase is clamped to the remaining balance', async () => {
    const db = createDb(env.DB)
    const userId = `cr-r-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const now = Date.UTC(2026, 9, 15)
    const paymentRef = `pi_cr_r_${crypto.randomUUID().slice(0, 8)}`

    await fire(db, {
      type: 'credits.purchased', eventId: 'evt_cr_r_1', providerId: 'stripe',
      userId, packId: 'starter', paymentRef,
    }, now)

    // Spend 300 of the 1000 → balance 700.
    const spent = await consumeCredits(db, { userId, cost: 300, idempotencyKey: `spend:${userId}` }, now)
    expect(spent.ok).toBe(true)

    // Stripe refunds carry no client_reference_id — resolve by paymentRef alone.
    const status = await fire(db, {
      type: 'purchase.refunded', eventId: 'evt_cr_r_2', providerId: 'stripe',
      userId: null, customerId: 'cus_refund', paymentRef,
    }, now + 1_000)
    expect(status).toBe(200)

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(0) // clamped, never negative

    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    const refund = ledger.find((r) => r.kind === 'refund')
    expect(refund).toBeDefined()
    expect(refund?.delta).toBe(-700) // the actual reversed amount
    expect(refund?.balanceAfter).toBe(0)
    expect(refund?.ref).toBe(paymentRef)
    expect(refund?.note).toMatch(/clamp/i)
  })

  test('a full refund reverses the whole grant with no clamp note', async () => {
    const db = createDb(env.DB)
    const userId = `cr-rf-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const now = Date.UTC(2026, 9, 15)
    const paymentRef = `pi_cr_rf_${crypto.randomUUID().slice(0, 8)}`

    await fire(db, {
      type: 'credits.purchased', eventId: 'evt_cr_rf_1', providerId: 'stripe',
      userId, packId: 'starter', paymentRef,
    }, now)

    expect(await fire(db, {
      type: 'purchase.refunded', eventId: 'evt_cr_rf_2', providerId: 'stripe',
      userId: null, customerId: 'cus_refund', paymentRef,
    }, now + 1_000)).toBe(200)

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(0)
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    const refund = ledger.find((r) => r.kind === 'refund')
    expect(refund?.delta).toBe(-1_000)
    expect(refund?.note ?? '').not.toMatch(/clamp/i)
  })
})

describe('3. a lifetime-only subscriber refund takes the lifetime path', () => {
  test('no credit ledger rows are touched', async () => {
    const db = createDb(env.DB)
    const userId = `cr-l-${crypto.randomUUID()}`
    const customerId = `cus_cr_l_${crypto.randomUUID().slice(0, 8)}`
    await seedUser(db, userId)
    await seedUserAndSubscription(db, {
      userId, customerId, status: 'active', plan: 'pro',
      lifetime: true, lifetimePaymentRef: 'pi_life_1',
    })

    const before = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(before).toHaveLength(0)

    const transition = await applyDomainEvent(db, {
      type: 'purchase.refunded', eventId: 'evt_cr_l_1', providerId: 'stripe',
      userId: null, customerId, paymentRef: 'pi_life_1',
    }, Date.UTC(2026, 9, 15))
    expect(transition).toEqual({ kind: 'deactivated', userId, reason: 'refunded' })

    const ent = await getEntitlementFor(db, userId)
    expect(ent.lifetime).toBe(false)
    expect(ent.plan).toBe('free')

    const after = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(after).toHaveLength(0)
  })
})

describe('4. startCreditCheckout', () => {
  test('returns the provider session URL and writes no subscription row', async () => {
    // Pin a Stripe product id on the real starter pack for the duration.
    const pack = creditPacks.find((p) => p.id === 'starter')!
    const original = pack.productIds.stripe
    pack.productIds.stripe = 'price_starter'

    let captured: CheckoutInput | null = null
    const stub: PaymentProvider = {
      id: 'stripe',
      displayName: 'Stripe',
      supportsPortal: true,
      cancelMode: 'at_period_end',
      ensureCustomer: async () => null,
      createCheckoutSession: async (input) => {
        captured = input
        return { url: 'https://checkout.example/credits' }
      },
      createPortalSession: async () => ({ url: 'https://portal.example' }),
      parseWebhook: async () => ({ type: 'ignored', eventId: 'x' }),
      cancelSubscription: async () => {},
    }

    const db = createDb(env.DB)
    const userId = `cr-c-${crypto.randomUUID()}`
    await seedUser(db, userId)

    try {
      const { url } = await startCreditCheckout(db, stub, { id: userId, email: `${userId}@t.io` }, 'starter', 'https://s', 'https://c')
      expect(url).toBe('https://checkout.example/credits')

      expect(captured).not.toBeNull()
      const input = captured!
      expect(input.mode).toBe('payment')
      expect(input.productId).toBe('price_starter')
      expect(input.userId).toBe(userId)
      expect(input.metadata).toMatchObject({ kind: 'credits', packId: 'starter', userId, provider: 'stripe' })
      // Stripe's checkout.session.completed carries no line-item price, so the
      // product id MUST round-trip through metadata — without it the webhook
      // cannot tell a credit pack from a plan and mis-grants a lifetime Pro.
      expect(input.metadata?.productId).toBe('price_starter')

      // The subscription table must be untouched.
      const subs = await db.select().from(subscription).where(eq(subscription.userId, userId))
      expect(subs).toHaveLength(0)
    } finally {
      pack.productIds.stripe = original
    }
  })

  test('refuses an unconfigured pack with the resolveCreditPack reason', async () => {
    const db = createDb(env.DB)
    const userId = `cr-cx-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const stub: PaymentProvider = {
      id: 'stripe',
      displayName: 'Stripe',
      supportsPortal: true,
      cancelMode: 'at_period_end',
      ensureCustomer: async () => null,
      createCheckoutSession: async () => { throw new Error('should not be called') },
      createPortalSession: async () => ({ url: 'x' }),
      parseWebhook: async () => ({ type: 'ignored', eventId: 'x' }),
      cancelSubscription: async () => {},
    }
    // 'nope' is not a shipped pack → unknown pack, thrown before any provider call.
    await expect(
      startCreditCheckout(db, stub, { id: userId, email: `${userId}@t.io` }, 'nope', 'https://s', 'https://c'),
    ).rejects.toThrow(/Unknown credit pack/)
  })
})

describe('5. onProActivated grants the plan-upgrade credit delta', () => {
  test('a free user upgrading to Pro gets topped up to the Pro allowance', async () => {
    const db = createDb(env.DB)
    const userId = `cr-h-${crypto.randomUUID()}`
    await seedUser(db, userId)
    // A free-tier monthly grant already made **this** period (100). The period
    // key must be the live one: a stale key means "no allowance issued yet",
    // which the hook correctly serves as a full monthly grant instead.
    const periodKey = periodKeyFor(Date.now())
    await db.insert(creditAccount).values({
      userId, balance: 100, periodKey, periodGrant: 100,
      lifetimePurchased: 0, lifetimeConsumed: 0,
      createdAt: new Date(Date.UTC(2026, 9, 1)), updatedAt: new Date(Date.UTC(2026, 9, 1)),
    })
    // The subscription row is already the upgraded plan (the hook fires after
    // the webhook has written it).
    await seedUserAndSubscription(db, { userId, customerId: `cus_${crypto.randomUUID().slice(0, 8)}`, status: 'active', plan: 'pro', subscriptionId: 'sub_h', priceId: 'price_pro' })

    const { billingHooks } = await import('./hooks')
    await billingHooks.onProActivated!({ db, userId, email: `${userId}@t.io` }, 'subscription')

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(5_000) // 100 free + 4_900 upgrade
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    const upgrade = ledger.find((r) => r.kind === 'grant.upgrade')
    expect(upgrade?.delta).toBe(4_900)
    expect(upgrade?.note).toMatch(/plan upgraded to pro/)
  })

  test('a user already at the new tier gets no upgrade grant', async () => {
    const db = createDb(env.DB)
    const userId = `cr-h2-${crypto.randomUUID()}`
    await seedUser(db, userId)
    await db.insert(creditAccount).values({
      userId, balance: 5_000, periodKey: periodKeyFor(Date.now()), periodGrant: 5_000,
      lifetimePurchased: 0, lifetimeConsumed: 0,
      createdAt: new Date(Date.UTC(2026, 9, 1)), updatedAt: new Date(Date.UTC(2026, 9, 1)),
    })
    await seedUserAndSubscription(db, { userId, customerId: `cus_${crypto.randomUUID().slice(0, 8)}`, status: 'active', plan: 'pro', subscriptionId: 'sub_h2', priceId: 'price_pro' })

    const { billingHooks } = await import('./hooks')
    await billingHooks.onProActivated!({ db, userId, email: `${userId}@t.io` }, 'subscription')

    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(ledger).toHaveLength(0)
  })
})

describe('6. startCreditCheckout never hands a foreign customer id to a provider', () => {
  /** Records what the adapter was asked to do. */
  function stubProvider(id: ProviderId, captured: CheckoutInput[]): PaymentProvider {
    return {
      id,
      displayName: id,
      supportsPortal: false,
      cancelMode: 'immediate',
      ensureCustomer: async () => null,
      createCheckoutSession: async (input) => {
        captured.push(input)
        return { url: `https://pay.example/${id}` }
      },
      createPortalSession: async () => ({ url: 'x' }),
      parseWebhook: async () => ({ type: 'ignored', eventId: 'x' }),
      cancelSubscription: async () => {},
    }
  }

  test('a row owned by another vendor yields null; the owning vendor gets its id back', async () => {
    const db = createDb(env.DB)
    const userId = `cr-xp-${crypto.randomUUID()}`
    await seedUser(db, userId)
    // The helper seeds a *Stripe* row with a `cus_` id — indistinguishable by
    // shape from Dodo's, which is exactly why ownership has to be compared.
    await seedUserAndSubscription(db, { userId, customerId: 'cus_shared_123', status: 'canceled', plan: 'free' })

    const pack = creditPacks[0]!
    const originalStripe = pack.productIds.stripe
    const originalDodo = pack.productIds.dodo
    const originalProviders = env.BILLING_PROVIDERS
    pack.productIds.stripe = 'price_starter'
    pack.productIds.dodo = 'pdt_starter'
    env.BILLING_PROVIDERS = 'stripe,dodo'
    env.DODO_PAYMENTS_API_KEY = 'dodo_test'
    env.DODO_PAYMENTS_WEBHOOK_KEY = 'whsec_test'

    try {
      const captured: CheckoutInput[] = []
      await startCreditCheckout(db, stubProvider('dodo', captured), { id: userId, email: `${userId}@t.io` }, pack.id, 'https://s', 'https://c')
      expect(captured[0]?.customerId).toBeNull()

      // Same vendor → reuse the id (no second customer record).
      await startCreditCheckout(db, stubProvider('stripe', captured), { id: userId, email: `${userId}@t.io` }, pack.id, 'https://s', 'https://c')
      expect(captured[1]?.customerId).toBe('cus_shared_123')
      // The pack price rides along for PayPal's Orders v2 amount.
      expect(captured[1]?.amountUsd).toBe(pack.amountUsd)
    } finally {
      pack.productIds.stripe = originalStripe
      pack.productIds.dodo = originalDodo
      env.BILLING_PROVIDERS = originalProviders
    }
  })
})

describe('7. refund clawback retries when the balance drops under it', () => {
  test('a debit refused by a concurrent consume is retried against the smaller balance', async () => {
    const db = createDb(env.DB)
    const userId = `cr-race-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const now = Date.UTC(2026, 9, 15)
    const paymentRef = `pi_cr_race_${crypto.randomUUID().slice(0, 8)}`

    // A 1 000-credit pack the buyer has not spent yet.
    await fire(db, {
      type: 'credits.purchased', eventId: 'evt_cr_race_1', providerId: 'stripe',
      userId, packId: 'starter', paymentRef,
    }, now)

    // The pre-read balance is deliberately the OLD value (1 000). A consume
    // commits before the guarded debit runs, so the first attempt is refused —
    // exactly the race `reverseCreditPurchase` has to survive without reporting
    // a clawback it never made.
    const result = await clawBackInBatches(
      {
        userId,
        granted: 1_000,
        balance: 1_000,
        idempotencyKey: `refund:stripe:${paymentRef}`,
        paymentRef,
        now: now + 1_000,
      },
      async (debit) => {
        if (debit.delta < 0) {
          await consumeCredits(db, { userId, cost: 700, idempotencyKey: `race:${userId}` }, now + 1_000)
        }
        return applyCreditDelta(db, debit)
      },
    )

    // The clawback landed (not silently skipped)…
    expect(result.applied).toBe(true)
    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(0)

    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    const refund = ledger.find((r) => r.kind === 'refund')
    expect(refund).toBeDefined()
    // …clamped to what was actually left (1 000 − 700 consumed).
    expect(refund?.delta).toBe(-300)
    expect(refund?.balanceAfter).toBe(0)
    expect(refund?.note).toMatch(/clamped from 1000 to remaining balance 300/)
    // Never negative, and the cache always equals the ledger.
    expect(ledger.reduce((acc, r) => acc + r.delta, 0)).toBe(0)
  })

  test('a balance drained to zero still records an auditable zero-value refund row', async () => {
    const db = createDb(env.DB)
    const userId = `cr-race0-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const now = Date.UTC(2026, 9, 21)
    const paymentRef = `pi_cr_race0_${crypto.randomUUID().slice(0, 8)}`

    await fire(db, {
      type: 'credits.purchased', eventId: 'evt_cr_race0_1', providerId: 'stripe',
      userId, packId: 'starter', paymentRef,
    }, now)

    const result = await clawBackInBatches(
      {
        userId,
        granted: 1_000,
        balance: 1_000,
        idempotencyKey: `refund:stripe:${paymentRef}`,
        paymentRef,
        now: now + 1_000,
      },
      async (debit) => {
        if (debit.delta < 0) {
          // Everything is spent before the debit reaches the database.
          await consumeCredits(db, { userId, cost: 1_000, idempotencyKey: `spendall:${userId}` }, now + 1_000)
        }
        return applyCreditDelta(db, debit)
      },
    )

    expect(result.applied).toBe(false)
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    const refund = ledger.find((r) => r.kind === 'refund')
    // The refund is still a refund: the row is the proof it was handled, which
    // is what stops the event falling through to the lifetime-revocation path.
    expect(refund).toBeDefined()
    expect(refund?.delta).toBe(0)
    expect(refund?.note).toMatch(/nothing left to reclaim/)
  })
})

describe('8. paid-tier upgrades top up the current month exactly once', () => {
  test('free → pro → enterprise in one month ends at the enterprise allowance, not the sum', async () => {
    const db = createDb(env.DB)
    const userId = `cr-up-${crypto.randomUUID()}`
    await seedUser(db, userId)
    const period = periodKeyFor(Date.now())
    // The free monthly grant has already run for this period.
    await db.insert(creditAccount).values({
      userId, balance: 100, periodKey: period, periodGrant: 100,
      lifetimePurchased: 0, lifetimeConsumed: 0,
      createdAt: new Date(), updatedAt: new Date(),
    })
    await seedUserAndSubscription(db, {
      userId,
      customerId: `cus_${crypto.randomUUID().slice(0, 8)}`,
      status: 'none',
      plan: 'free',
    })

    const { runBillingHooks } = await import('./hooks')
    const now = Date.now()

    // First payment: not entitled → entitled, so this is an activation.
    const activated = await applyDomainEvent(db, {
      type: 'subscription.upserted', eventId: 'evt_up_1', providerId: 'stripe',
      userId, customerId: null, subscriptionId: 'sub_up', status: 'active', plan: 'pro',
      productId: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
    }, now)
    expect(activated).toMatchObject({ kind: 'activated' })
    if (activated) await runBillingHooks(db, activated)

    let acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(5_000)
    expect(acct[0]?.periodGrant).toBe(5_000)

    // Mid-month upgrade: no activation edge, but the allowance must grow.
    const upgraded = await applyDomainEvent(db, {
      type: 'subscription.upserted', eventId: 'evt_up_2', providerId: 'stripe',
      userId, customerId: null, subscriptionId: 'sub_up', status: 'active', plan: 'enterprise',
      productId: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
    }, now + 1_000)
    expect(upgraded).toEqual({ kind: 'upgraded', userId, from: 'pro', to: 'enterprise' })
    if (upgraded) await runBillingHooks(db, upgraded)

    acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    // enterprise monthly allowance (50 000); periodGrant accumulates the deltas, so a
    // double-upgrade cannot over-grant (would be 55 000 with period_grant
    // overwritten on grant.upgrade).
    expect(acct[0]?.periodGrant).toBe(50_000)
    expect(acct[0]?.balance).toBe(50_000)

    // A duplicate upgrade event must not grant again.
    const again = await applyDomainEvent(db, {
      type: 'subscription.upserted', eventId: 'evt_up_3', providerId: 'stripe',
      userId, customerId: null, subscriptionId: 'sub_up', status: 'active', plan: 'enterprise',
      productId: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
    }, now + 2_000)
    expect(again).toBeNull()
    if (again) await runBillingHooks(db, again)
    acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    expect(acct[0]?.balance).toBe(50_000)
  })

  test('a brand-new user with no credit account row still receives the allowance', async () => {
    const db = createDb(env.DB)
    const userId = `cr-new-${crypto.randomUUID()}`
    await seedUser(db, userId) // user only: no credit_account, no subscription
    await seedUserAndSubscription(db, {
      userId,
      customerId: `cus_${crypto.randomUUID().slice(0, 8)}`,
      status: 'active',
      plan: 'pro',
      subscriptionId: 'sub_new',
    })

    const { billingHooks } = await import('./hooks')
    await billingHooks.onProActivated!({ db, userId, email: `${userId}@t.io` }, 'subscription')

    const acct = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
    // Previously `applyCreditDelta`'s INSERT required the account row, so this
    // grant was silently dropped for exactly the users the hook exists for.
    expect(acct[0]?.balance).toBe(5_000)
    expect(acct[0]?.periodGrant).toBe(5_000)
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))
    expect(ledger).toHaveLength(1)
    expect(ledger[0]?.kind).toBe('grant.monthly')
  })
})
