/**
 * Cross-provider billing compliance matrix (node pool, no network, no D1).
 *
 * Five adapters, three invariants. Each vendor has its own vocabulary, payload
 * shape and signature scheme, and every one of them has historically broken at
 * least one of these — so the same matrix is applied to all five rather than
 * trusting five separate test files to stay in step:
 *
 *   1. **A recurring subscription payment never emits `purchase.completed`.**
 *      `purchase.completed` means "one-time buy → `lifetime: true`, cancel any
 *      live subscription". Emitting it for an invoice cancels the subscription
 *      the customer is still paying for and pins them to a lifetime grant.
 *   2. **The product id decides the tier, not stale checkout metadata.**
 *      `metadata.plan` is what we wrote when the checkout was created; a
 *      Customer Portal upgrade changes the product id and never rewrites it. If
 *      metadata wins, an enterprise customer stays on pro forever.
 *   3. **A delivery that cannot be verified throws.** Never normalize a body we
 *      could not authenticate — the route maps the throw to 400/401/502.
 */
import { describe, expect, test, afterAll } from 'vitest'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { planTiers } from '../plans'
import type { DomainEvent } from '../entitlement'
import type { PaymentProvider } from '../payment'
import { PROVIDER_IDS, type ProviderId } from '@/lib/billing-providers'
import { createCreemProvider } from './creem'
import { createDodoProvider } from './dodo'
import { createPaypalProvider } from './paypal'
import { createStripeProvider } from './stripe'
import { createWaffoProvider } from './waffo'

/** Product ids this suite registers for the enterprise tier, one per vendor. */
const ENTERPRISE_PRODUCT: Record<ProviderId, string> = {
  stripe: 'price_compliance_enterprise',
  waffo: 'waffo_compliance_enterprise',
  creem: 'creem_compliance_enterprise',
  paypal: 'P-COMPLIANCE-ENTERPRISE',
  dodo: 'pdt_compliance_enterprise',
}

/**
 * Register the enterprise product ids in `plans.config.ts` for the duration of the
 * suite. The shipped template leaves every product id blank (they are per
 * deployment), so `tierForProduct` would resolve nothing without this.
 */
const registered: { provider: ProviderId; previous: string | undefined }[] = []

function registerEnterpriseProducts(): void {
  const tier = planTiers.find((t) => t.id === 'enterprise')
  if (!tier) throw new Error('plans.config.ts has no enterprise tier')
  // `planTiers` is `as const`; the product-id map is mutable at runtime (the
  // credits tests patch pack ids the same way).
  const ids = tier.monthly.productIds as Record<ProviderId, string | undefined>
  for (const provider of PROVIDER_IDS) {
    registered.push({ provider, previous: ids[provider] })
    ids[provider] = ENTERPRISE_PRODUCT[provider]
  }
}

function restoreEnterpriseProducts(): void {
  const tier = planTiers.find((t) => t.id === 'enterprise')
  const ids = tier!.monthly.productIds as Record<ProviderId, string | undefined>
  for (const { provider, previous } of registered.splice(0)) {
    ids[provider] = previous
  }
}

registerEnterpriseProducts()
afterAll(() => {
  restoreEnterpriseProducts()
})

// ---------------------------------------------------------------------------
// Signing helpers — one per vendor, each the vendor's real scheme
// ---------------------------------------------------------------------------

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes))

async function hmac(secret: string, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
}

const STRIPE_SECRET = 'whsec_compliance'
const CREEM_SECRET = 'creem_compliance_secret'
/** Dodo hands out `whsec_<base64>`; the HMAC key is the *decoded* secret. */
const DODO_KEY = 'dodo_compliance_secret'
const DODO_SECRET = `whsec_${btoa(DODO_KEY)}`

async function stripeHeaders(body: string, secret = STRIPE_SECRET): Promise<Record<string, string>> {
  const t = Math.floor(Date.now() / 1000)
  return { 'stripe-signature': `t=${t},v1=${hex(await hmac(secret, `${t}.${body}`))}` }
}

async function creemHeaders(body: string, secret = CREEM_SECRET): Promise<Record<string, string>> {
  return { 'creem-signature': hex(await hmac(secret, body)) }
}

async function dodoHeaders(body: string, secret = DODO_SECRET): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const id = `msg_${crypto.randomUUID()}`
  const mac = new Uint8Array(await hmac(secret, `${id}.${timestamp}.${body}`))
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${b64(mac)}` }
}

/** A fresh RSA keypair for Waffo: the SDK verifies RSA-SHA256 over `t.payload`. */
const waffoKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const WAFFO_PUBLIC_KEY = waffoKeys.publicKey as unknown as string
const WAFFO_PRIVATE_KEY = waffoKeys.privateKey as unknown as string

function waffoHeaders(body: string, privateKey = WAFFO_PRIVATE_KEY): Record<string, string> {
  const t = String(Date.now())
  const signer = createSign('RSA-SHA256')
  signer.update(`${t}.${body}`)
  signer.end()
  return { 'x-waffo-signature': `t=${t},v1=${signer.sign(privateKey, 'base64')}` }
}

/** PayPal verifies remotely: the injected fetch answers OAuth + verify calls. */
const PAYPAL_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api-m.sandbox.paypal.com/certs/x.pem',
  'paypal-transmission-id': 'trans-1',
  'paypal-transmission-sig': 'sig-1',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
}

let paypalVerdict = 'SUCCESS'

const paypalFetch = (async (input: string | URL | Request) => {
  const url = String(input)
  const json = url.endsWith('/v1/oauth2/token')
    ? { access_token: 'tok_compliance' }
    : { verification_status: paypalVerdict }
  return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } })
}) as unknown as typeof fetch

// ---------------------------------------------------------------------------
// One driver per vendor
// ---------------------------------------------------------------------------

interface ComplianceDriver {
  /** A recurring subscription charge / subscription-mode checkout delivery. */
  recurringPayment: () => Promise<DomainEvent>
  /** Subscription update: stale `metadata.plan = 'pro'`, upgraded product id. */
  upgradedSubscription: () => Promise<DomainEvent>
  /** A delivery that fails verification. */
  forged: () => Promise<unknown>
}

function provider(providerId: ProviderId): PaymentProvider {
  switch (providerId) {
    case 'stripe':
      return createStripeProvider({ STRIPE_SECRET_KEY: 'sk_compliance', STRIPE_WEBHOOK_SECRET: STRIPE_SECRET })
    case 'waffo':
      return createWaffoProvider({
        WAFFO_MERCHANT_ID: 'MER_compliance',
        WAFFO_PRIVATE_KEY: WAFFO_PRIVATE_KEY,
        WAFFO_WEBHOOK_PUBLIC_KEY: WAFFO_PUBLIC_KEY,
      })
    case 'creem':
      return createCreemProvider({ CREEM_API_KEY: 'creem_compliance', CREEM_WEBHOOK_SECRET: CREEM_SECRET })
    case 'paypal':
      return createPaypalProvider(
        {
          PAYPAL_CLIENT_ID: 'cid',
          PAYPAL_CLIENT_SECRET: 'csecret',
          PAYPAL_WEBHOOK_ID: 'WH-COMPLIANCE',
          PAYPAL_ENV: 'sandbox',
        },
        paypalFetch,
      )
    case 'dodo':
      return createDodoProvider({ DODO_PAYMENTS_API_KEY: 'dodo_compliance', DODO_PAYMENTS_WEBHOOK_KEY: DODO_SECRET })
  }
}

/** Deliver a JSON payload with this vendor's valid signature. */
async function deliver(
  providerId: ProviderId,
  payload: unknown,
  options: { headers?: 'valid' | 'forged'; json?: string } = {},
): Promise<DomainEvent> {
  const body = options.json ?? JSON.stringify(payload)
  const adp = provider(providerId)
  const forged = options.headers === 'forged'
  switch (providerId) {
    case 'stripe':
      return adp.parseWebhook(body, await stripeHeaders(body, forged ? 'whsec_wrong' : STRIPE_SECRET))
    case 'waffo':
      return adp.parseWebhook(
        body,
        forged ? waffoHeaders(body, generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey as unknown as string) : waffoHeaders(body),
      )
    case 'creem':
      return adp.parseWebhook(body, await creemHeaders(body, forged ? 'wrong-secret' : CREEM_SECRET))
    case 'paypal':
      paypalVerdict = forged ? 'FAILURE' : 'SUCCESS'
      return adp.parseWebhook(body, PAYPAL_HEADERS)
    case 'dodo':
      return adp.parseWebhook(body, await dodoHeaders(body, forged ? `whsec_${btoa('wrong_secret')}` : DODO_KEY))
  }
}

const drivers: Record<ProviderId, ComplianceDriver> = {
  stripe: {
    recurringPayment: () => deliver('stripe', {
      id: 'evt_stripe_recurring',
      type: 'checkout.session.completed',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'cs_recurring',
          object: 'checkout.session',
          // A subscription checkout, already paid.
          mode: 'subscription',
          payment_status: 'paid',
          customer: 'cus_recurring',
          client_reference_id: 'user-1',
          metadata: { plan: 'pro' },
        },
      },
    }),
    upgradedSubscription: () => deliver('stripe', {
      id: 'evt_stripe_upgrade',
      type: 'customer.subscription.updated',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'sub_upgrade',
          object: 'subscription',
          customer: 'cus_upgrade',
          status: 'active',
          cancel_at_period_end: false,
          // Stale metadata from the original checkout; the price id is the truth.
          metadata: { plan: 'pro' },
          items: {
            data: [{ price: { id: ENTERPRISE_PRODUCT.stripe }, current_period_end: Math.floor(Date.now() / 1000) + 86_400 }],
          },
        },
      },
    }),
    forged: () => deliver('stripe', { id: 'evt_forged' }, { headers: 'forged' }),
  },

  waffo: {
    recurringPayment: () => deliver('waffo', {
      id: 'evt_waffo_recurring',
      eventType: 'subscription.payment_succeeded',
      timestamp: new Date().toISOString(),
      data: {
        orderId: 'ord_recurring',
        productId: ENTERPRISE_PRODUCT.waffo,
        orderStatus: 'paid',
        orderMetadata: { userId: 'user-1', plan: 'pro' },
      },
    }),
    upgradedSubscription: () => deliver('waffo', {
      id: 'evt_waffo_upgrade',
      eventType: 'subscription.plan_changed',
      timestamp: new Date().toISOString(),
      data: {
        orderId: 'ord_upgrade',
        productId: ENTERPRISE_PRODUCT.waffo,
        orderStatus: 'active',
        orderMetadata: { userId: 'user-1', plan: 'pro' },
      },
    }),
    forged: () => deliver('waffo', { id: 'evt_forged' }, { headers: 'forged' }),
  },

  creem: {
    recurringPayment: () => deliver('creem', {
      id: 'evt_creem_recurring',
      eventType: 'checkout.completed',
      created_at: Math.floor(Date.now() / 1000),
      object: {
        id: 'ch_recurring',
        object: 'checkout',
        metadata: { userId: 'user-1', plan: 'pro' },
        // The checkout that created a subscription: its first invoice.
        subscription: 'sub_recurring',
        order: { id: 'ord_recurring' },
        product: ENTERPRISE_PRODUCT.creem,
      },
    }),
    upgradedSubscription: () => deliver('creem', {
      id: 'evt_creem_upgrade',
      eventType: 'subscription.update',
      created_at: Math.floor(Date.now() / 1000),
      object: {
        subscription: {
          id: 'sub_upgrade_creem',
          status: 'active',
          // Stale metadata from checkout — the product id must win.
          metadata: { userId: 'user-1', plan: 'pro' },
          product: ENTERPRISE_PRODUCT.creem,
        },
        customer: 'cust_creem',
      },
    }),
    forged: () => deliver('creem', { id: 'evt_forged' }, { headers: 'forged' }),
  },

  paypal: {
    recurringPayment: () => deliver('paypal', {
      id: 'evt_paypal_recurring',
      event_type: 'PAYMENT.SALE.COMPLETED',
      create_time: new Date().toISOString(),
      resource: {
        id: 'SALE-RECURRING',
        // The subscription this invoice belongs to — an invoice, not a buy.
        billing_agreement_id: 'I-RECURRING',
        custom_id: 'user-1',
        invoice_id: ENTERPRISE_PRODUCT.paypal,
        amount: { total: '9.00', currency: 'USD' },
      },
    }),
    upgradedSubscription: () => deliver('paypal', {
      id: 'evt_paypal_upgrade',
      event_type: 'BILLING.SUBSCRIPTION.RE-ACTIVATED',
      create_time: new Date().toISOString(),
      resource: {
        id: 'I-UPGRADE',
        status: 'ACTIVE',
        custom_id: 'user-1',
        // The plan id is PayPal's product id; there is no metadata channel.
        plan_id: ENTERPRISE_PRODUCT.paypal,
        plan: { id: ENTERPRISE_PRODUCT.paypal },
        metadata: { plan: 'pro' },
      },
    }),
    forged: () => deliver('paypal', { id: 'evt_forged' }, { headers: 'forged' }),
  },

  dodo: {
    recurringPayment: () => deliver('dodo', {
      type: 'payment.succeeded',
      timestamp: new Date().toISOString(),
      data: {
        payment_id: 'pay_recurring',
        // An invoice for a subscription, not a one-off sale.
        subscription_id: 'sub_recurring_dodo',
        product_cart: [{ product_id: ENTERPRISE_PRODUCT.dodo }],
        metadata: { userId: 'user-1', plan: 'pro' },
        customer: { customer_id: 'cus_dodo' },
      },
    }),
    upgradedSubscription: () => deliver('dodo', {
      type: 'subscription.updated',
      timestamp: new Date().toISOString(),
      data: {
        subscription_id: 'sub_upgrade_dodo',
        status: 'active',
        product_id: ENTERPRISE_PRODUCT.dodo,
        // Stale metadata from checkout — the product id must win.
        metadata: { userId: 'user-1', plan: 'pro' },
        customer: { customer_id: 'cus_dodo' },
      },
    }),
    forged: () => deliver('dodo', { type: 'payment.succeeded' }, { headers: 'forged' }),
  },
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

describe.each(PROVIDER_IDS)('%s', (providerId) => {
  test('1. a recurring subscription payment never emits purchase.completed', async () => {
    const event = await drivers[providerId].recurringPayment()
    expect(event.type, `${providerId} turned a subscription charge into a one-time purchase`).not.toBe(
      'purchase.completed',
    )
  })

  test('2. an upgraded product id beats stale metadata.plan = pro', async () => {
    const event = await drivers[providerId].upgradedSubscription()
    // Only subscription-shaped events carry a plan we can compare; a deletion or
    // an ignore would mean the delivery itself was dropped, which is a failure
    // of this invariant too.
    expect(event.type, `${providerId} dropped the upgrade event`).toBe('subscription.upserted')
    if (event.type !== 'subscription.upserted') return
    expect(event.plan, `${providerId} let stale metadata.plan win over the product id`).toBe('enterprise')
    expect(event.productId).toBe(ENTERPRISE_PRODUCT[providerId])
  })

  test('3. an unverifiable delivery throws instead of being normalized', async () => {
    await expect(drivers[providerId].forged()).rejects.toThrow()
  })
})

test('the matrix really covers every shipped provider', () => {
  expect(Object.keys(drivers).sort()).toEqual([...PROVIDER_IDS].sort())
})
