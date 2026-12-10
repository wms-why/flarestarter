import { describe, expect, test, vi } from 'vitest'
import {
  createPaypalProvider,
  invoiceIdFor,
  isSubscriptionPlanId,
  normalizePaypalEventType,
  productIdFromInvoiceId,
  type PaypalEnv,
} from '@/features/billing/providers/paypal'
import { creditPacks } from '@/features/credits/credit-packs'

const ENV: PaypalEnv = {
  PAYPAL_CLIENT_ID: 'cid',
  PAYPAL_CLIENT_SECRET: 'csecret',
  PAYPAL_WEBHOOK_ID: 'WH-1',
  PAYPAL_ENV: 'sandbox',
}

const APPROVE_LINKS = [
  { rel: 'self', href: 'https://api-m.sandbox.paypal.com/v1/thing' },
  { rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=EC-TEST' },
]

/** Records every request so tests can assert on the exact shapes sent. */
function stubFetch(routes: Record<string, { status?: number; json: unknown }>) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = []
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const raw = typeof init?.body === 'string' ? init.body : undefined
    calls.push({
      url,
      method,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      // The OAuth call is form-encoded, not JSON — keep it verbatim so the test
      // can assert on the exact grant_type payload.
      body: raw && raw.trimStart().startsWith('{') ? JSON.parse(raw) : raw,
    })
    const route = routes[`${method} ${url}`] ?? routes[url]
    if (!route) throw new Error(`unstubbed request: ${method} ${url}`)
    const status = route.status ?? 200
    // A 204 must carry no body or the Response constructor throws.
    if (status === 204) return new Response(null, { status })
    return new Response(JSON.stringify(route.json), { status, headers: { 'Content-Type': 'application/json' } })
  })
  return { impl: impl as unknown as typeof fetch, calls }
}

const TOKEN = { 'POST https://api-m.sandbox.paypal.com/v1/oauth2/token': { json: { access_token: 'tok_123' } } }

const PAYPAL_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api-m.sandbox.paypal.com/certs/x.pem',
  'paypal-transmission-id': 'trans-1',
  'paypal-transmission-sig': 'sig-1',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
}

describe('normalizePaypalEventType', () => {
  test('maps the capture/sale lifecycle onto our vocabulary', () => {
    expect(normalizePaypalEventType('PAYMENT.CAPTURE.COMPLETED')).toBe('purchase.completed')
    expect(normalizePaypalEventType('PAYMENT.SALE.COMPLETED')).toBe('purchase.completed')
    expect(normalizePaypalEventType('PAYMENT.CAPTURE.REFUNDED')).toBe('purchase.refunded')
    expect(normalizePaypalEventType('PAYMENT.CAPTURE.REVERSED')).toBe('purchase.refunded')
  })

  test('maps subscription lifecycle and failures', () => {
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.ACTIVATED')).toBe('subscription.upserted')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.RENEWED')).toBe('subscription.upserted')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.CANCELLED')).toBe('subscription.deleted')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.EXPIRED')).toBe('subscription.deleted')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.PAYMENT.FAILED')).toBe('payment.failed')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.SUSPENDED')).toBe('payment.failed')
  })

  test('events we do not act on collapse to ignored', () => {
    expect(normalizePaypalEventType('CHECKOUT.ORDER.APPROVED')).toBe('ignored')
    expect(normalizePaypalEventType('BILLING.SUBSCRIPTION.CREATED')).toBe('ignored')
    expect(normalizePaypalEventType('')).toBe('ignored')
  })
})

describe('isSubscriptionPlanId', () => {
  test('the P- prefix is what routes to the Subscriptions API', () => {
    expect(isSubscriptionPlanId('P-ABC123')).toBe(true)
    expect(isSubscriptionPlanId('PRO-ABC123')).toBe(false)
    expect(isSubscriptionPlanId('prod_abc')).toBe(false)
  })
})

describe('createPaypalProvider — checkout', () => {
  test('a P- id creates a subscription and returns the approve link', async () => {
    const { impl, calls } = stubFetch({
      ...TOKEN,
      'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions': { json: { id: 'I-BSUB1', links: APPROVE_LINKS } },
    })
    const provider = createPaypalProvider(ENV, impl)
    const { url } = await provider.createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'P-ABC123',
      mode: 'subscription', successUrl: 'https://app.test/app?checkout=success',
      cancelUrl: 'https://app.test/app?checkout=cancelled', metadata: { userId: 'u1' },
    })
    expect(url).toBe('https://www.sandbox.paypal.com/checkoutnow?token=EC-TEST')

    const sub = calls.find((c) => c.url.endsWith('/v1/billing/subscriptions'))!
    expect(sub.body).toMatchObject({
      plan_id: 'P-ABC123',
      subscriber: { email_address: 'a@b.c' },
      // custom_id is the only handle that ties the webhook back to our user.
      custom_id: 'u1',
      application_context: { return_url: 'https://app.test/app?checkout=success', cancel_url: 'https://app.test/app?checkout=cancelled' },
    })
    // Idempotency header on a money-moving create call.
    expect(sub.headers['PayPal-Request-Id']).toBeTruthy()
    expect(sub.headers.Authorization).toBe('Bearer tok_123')
  })

  test('OAuth uses client-credentials basic auth', async () => {
    const { impl, calls } = stubFetch({
      ...TOKEN,
      'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions': { json: { id: 'I-1', links: APPROVE_LINKS } },
    })
    await createPaypalProvider(ENV, impl).createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'P-A', mode: 'subscription',
      successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
    })
    const token = calls[0]
    expect(token.url).toContain('/v1/oauth2/token')
    expect(token.body).toBe('grant_type=client_credentials')
    expect(token.headers.Authorization).toBe(`Basic ${btoa('cid:csecret')}`)
  })

  test('a response with no approve link fails loudly rather than redirecting nowhere', async () => {
    const { impl } = stubFetch({
      ...TOKEN,
      'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions': { json: { id: 'I-1', links: [{ rel: 'self', href: 'x' }] } },
    })
    await expect(createPaypalProvider(ENV, impl).createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'P-A', mode: 'subscription',
      successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
    })).rejects.toThrow(/approve link/)
  })

  test('live mode talks to api-m.paypal.com', async () => {
    const { impl, calls } = stubFetch({
      'POST https://api-m.paypal.com/v1/oauth2/token': { json: { access_token: 'live_tok' } },
      'POST https://api-m.paypal.com/v1/billing/subscriptions': { json: { id: 'I-1', links: APPROVE_LINKS } },
    })
    await createPaypalProvider({ ...ENV, PAYPAL_ENV: 'live' }, impl).createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'P-A', mode: 'subscription',
      successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
    })
    expect(calls.every((c) => c.url.includes('api-m.paypal.com'))).toBe(true)
  })

  test('portal is unavailable — the account page offers in-app cancel instead', () => {
    expect(createPaypalProvider(ENV).supportsPortal).toBe(false)
  })
})

describe('createPaypalProvider — webhook verification', () => {
  const event = {
    id: 'WH-EVT-1',
    event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
    create_time: '2026-01-01T00:00:00Z',
    resource: { id: 'I-SUB1', plan_id: 'P-ABC', custom_id: 'u1', billing_info: { next_billing_time: '2026-02-01T00:00:00Z' } },
  }
  const body = JSON.stringify(event)

  function routes(verification: { status?: number; json: unknown }) {
    return {
      ...TOKEN,
      'POST https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature': verification,
    }
  }

  test('forwards all five headers, the webhook id, and the parsed event', async () => {
    const { impl, calls } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    await createPaypalProvider(ENV, impl).parseWebhook(body, PAYPAL_HEADERS)
    const verify = calls.find((c) => c.url.includes('verify-webhook-signature'))!
    expect(verify.body).toMatchObject({
      auth_algo: 'SHA256withRSA',
      cert_url: 'https://api-m.sandbox.paypal.com/certs/x.pem',
      transmission_id: 'trans-1',
      transmission_sig: 'sig-1',
      transmission_time: '2026-01-01T00:00:00Z',
      webhook_id: 'WH-1',
      webhook_event: event,
    })
  })

  test('a SUCCESS verdict normalizes into an upsert carrying userId and period end', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const out = await createPaypalProvider(ENV, impl).parseWebhook(body, PAYPAL_HEADERS)
    expect(out).toEqual({
      type: 'subscription.upserted',
      eventId: 'WH-EVT-1',
      providerId: 'paypal',
      userId: 'u1',
      customerId: null,
      subscriptionId: 'I-SUB1',
      status: 'active',
      plan: null,
      productId: 'P-ABC',
      currentPeriodEnd: Date.parse('2026-02-01T00:00:00Z'),
      cancelAtPeriodEnd: false,
      occurredAt: Date.parse('2026-01-01T00:00:00Z'),
    })
  })

  test('a non-SUCCESS verdict throws, and no verification is skipped', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'FAILURE' } }))
    await expect(createPaypalProvider(ENV, impl).parseWebhook(body, PAYPAL_HEADERS)).rejects.toThrow(/verification failed/)
  })

  test('a 5xx from the verify endpoint throws a distinct error so routes can answer 502 and let PayPal retry', async () => {
    const { impl } = stubFetch(routes({ status: 503, json: {} }))
    await expect(createPaypalProvider(ENV, impl).parseWebhook(body, PAYPAL_HEADERS))
      .rejects.toThrow(/verify-webhook-signature call failed \(503\)/)
  })

  test('missing any of the five headers fails before we spend a token mint', async () => {
    const { impl, calls } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    for (const key of Object.keys(PAYPAL_HEADERS)) {
      const partial = { ...PAYPAL_HEADERS, [key]: null }
      await expect(createPaypalProvider(ENV, impl).parseWebhook(body, partial)).rejects.toThrow(/Incomplete PayPal signature headers/)
    }
    expect(calls).toHaveLength(0)
  })

  test('an event with no custom_id cannot be attributed and is ignored', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const anonymous = JSON.stringify({ ...event, resource: { id: 'I-SUB1', plan_id: 'P-ABC' } })
    expect(await createPaypalProvider(ENV, impl).parseWebhook(anonymous, PAYPAL_HEADERS)).toEqual({ type: 'ignored', eventId: 'WH-EVT-1' })
  })

  test('an ACTIVATED event grants access — a hardcoded status here would revoke it', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const out = await createPaypalProvider(ENV, impl).parseWebhook(body, PAYPAL_HEADERS)
    expect(out.type).toBe('subscription.upserted')
    expect(out).toMatchObject({ status: 'active' })
  })

  test('a CANCELLED event revokes access', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const cancelled = JSON.stringify({ ...event, event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: 'I-SUB1', custom_id: 'u1' } })
    expect(await createPaypalProvider(ENV, impl).parseWebhook(cancelled, PAYPAL_HEADERS))
      .toMatchObject({ type: 'subscription.deleted', status: 'canceled' })
  })

  test('a SUSPENDED event surfaces as a payment failure, not a cancellation', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const suspended = JSON.stringify({ ...event, event_type: 'BILLING.SUBSCRIPTION.SUSPENDED', resource: { id: 'I-SUB1', custom_id: 'u1' } })
    expect((await createPaypalProvider(ENV, impl).parseWebhook(suspended, PAYPAL_HEADERS)).type).toBe('payment.failed')
  })

  test('unrelated event types are ignored without touching the resource', async () => {
    const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
    const approved = JSON.stringify({ id: 'WH-EVT-2', event_type: 'CHECKOUT.ORDER.APPROVED', resource: {} })
    expect(await createPaypalProvider(ENV, impl).parseWebhook(approved, PAYPAL_HEADERS)).toEqual({ type: 'ignored', eventId: 'WH-EVT-2' })
  })

  test('a capture whose purchase unit references a credit pack routes to credits.purchased', async () => {
    const pack = creditPacks.find((p) => p.id === 'starter')!
    const original = pack.productIds.paypal
    pack.productIds.paypal = 'CRED-starter'
    try {
      const { impl } = stubFetch(routes({ json: { verification_status: 'SUCCESS' } }))
      const capture = JSON.stringify({
        id: 'WH-EVT-CAP',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        create_time: '2026-01-01T00:00:00Z',
        resource: {
          id: 'CAP-1',
          custom_id: 'u1',
          purchase_units: [{ reference_id: 'CRED-starter' }],
        },
      })
      const out = await createPaypalProvider(ENV, impl).parseWebhook(capture, PAYPAL_HEADERS)
      expect(out).toEqual({
        type: 'credits.purchased',
        eventId: 'WH-EVT-CAP',
        providerId: 'paypal',
        userId: 'u1',
        packId: 'starter',
        paymentRef: 'CAP-1',
      })
    } finally {
      pack.productIds.paypal = original
    }
  })
})

describe('createPaypalProvider — cancel', () => {
  test('204 resolves; a 404 is treated as already-gone rather than an error', async () => {
    const ok = stubFetch({ ...TOKEN, 'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-1/cancel': { status: 204, json: {} } })
    await expect(createPaypalProvider(ENV, ok.impl).cancelSubscription('I-1')).resolves.toBeUndefined()

    const gone = stubFetch({ ...TOKEN, 'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-1/cancel': { status: 404, json: {} } })
    await expect(createPaypalProvider(ENV, gone.impl).cancelSubscription('I-1')).resolves.toBeUndefined()
  })

  test('a real failure propagates', async () => {
    const { impl } = stubFetch({ ...TOKEN, 'POST https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-1/cancel': { status: 500, json: {} } })
    await expect(createPaypalProvider(ENV, impl).cancelSubscription('I-1')).rejects.toThrow(/cancel-subscription failed \(500\)/)
  })
})

describe('createPaypalProvider — one-time orders (credit packs)', () => {
  const ORDER_URL = 'POST https://api-m.sandbox.paypal.com/v2/checkout/orders'

  test('purchase_units carries amount, reference_id, invoice_id and custom_id', async () => {
    // Orders v2 rejects an order with no `amount`; `invoice_id` is what the
    // CAPTURE.COMPLETED payload echoes back, so it is how a one-time purchase is
    // classified as a credit pack at webhook time.
    const { impl, calls } = stubFetch({
      ...TOKEN,
      [ORDER_URL]: { json: { id: 'O-1', links: APPROVE_LINKS } },
    })
    const out = await createPaypalProvider(ENV, impl).createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'CRED-starter', mode: 'payment',
      amountUsd: 5,
      successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
    })
    expect(out.url).toContain('checkoutnow')

    const order = calls.find((c) => c.url.endsWith('/v2/checkout/orders'))!
    expect(order.body).toMatchObject({
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: 'CRED-starter',
        // Unique per order, product id preserved as the prefix (see below).
        invoice_id: expect.stringMatching(/^CRED-starter::[0-9a-f-]{36}$/),
        custom_id: 'u1',
        amount: { currency_code: 'USD', value: '5.00' },
      }],
    })
  })

  test('two orders for the same product get distinct invoice ids (PayPal rejects a duplicate)', async () => {
    // PayPal Business enforces global `invoice_id` uniqueness ("Block Accidental
    // Payments") and answers DUPLICATE_INVOICE_ID (422) otherwise — with a bare
    // product id only the *first* purchase of a pack ever succeeded.
    const { impl, calls } = stubFetch({
      ...TOKEN,
      [ORDER_URL]: { json: { id: 'O-1', links: APPROVE_LINKS } },
    })
    const provider = createPaypalProvider(ENV, impl)
    for (let i = 0; i < 2; i++) {
      await provider.createCheckoutSession({
        userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'CRED-starter', mode: 'payment',
        amountUsd: 5,
        successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
      })
    }

    const invoices = calls
      .filter((c) => c.url.endsWith('/v2/checkout/orders'))
      .map((c) => (c.body as { purchase_units: { invoice_id: string }[] }).purchase_units[0]!.invoice_id)

    expect(invoices).toHaveLength(2)
    expect(invoices[0]).not.toBe(invoices[1])
    for (const invoice of invoices) {
      expect(invoice).toMatch(/^CRED-starter::/)
      // PayPal's hard limit; the suffix costs 38 chars, so this must hold for
      // every real product id.
      expect(invoice.length).toBeLessThanOrEqual(127)
    }
  })

  test('an unpriced one-time order is refused instead of being created for $0.00', async () => {
    const { impl, calls } = stubFetch({ ...TOKEN })
    await expect(createPaypalProvider(ENV, impl).createCheckoutSession({
      userId: 'u1', userEmail: 'a@b.c', customerId: null, productId: 'CRED-starter', mode: 'payment',
      successUrl: 'https://app.test/s', cancelUrl: 'https://app.test/c', metadata: { userId: 'u1' },
    })).rejects.toThrow(/positive amountUsd/)
    expect(calls.some((c) => c.url.endsWith('/v2/checkout/orders'))).toBe(false)
  })

  test('a capture that only echoes invoice_id still classifies the credit pack', async () => {
    const pack = creditPacks.find((p) => p.id === 'starter')!
    const original = pack.productIds.paypal
    pack.productIds.paypal = 'CRED-starter'
    try {
      const { impl } = stubFetch({
        ...TOKEN,
        'POST https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature': {
          json: { verification_status: 'SUCCESS' },
        },
      })
      const capture = JSON.stringify({
        id: 'WH-EVT-CAP2',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        create_time: '2026-01-01T00:00:00Z',
        resource: {
          id: 'CAP-2',
          custom_id: 'u1',
          // No purchase_units on the capture object — only this echo.
          invoice_id: 'CRED-starter',
          supplementary_data: { related_ids: { order_id: 'O-2' } },
        },
      })
      expect(await createPaypalProvider(ENV, impl).parseWebhook(capture, PAYPAL_HEADERS)).toEqual({
        type: 'credits.purchased',
        eventId: 'WH-EVT-CAP2',
        providerId: 'paypal',
        userId: 'u1',
        packId: 'starter',
        paymentRef: 'O-2',
      })
    } finally {
      pack.productIds.paypal = original
    }
  })

  test('a recurring subscription invoice is ignored, never a lifetime purchase', async () => {
    // PAYMENT.SALE.COMPLETED is also how subscription invoices arrive. Treating
    // one as a one-time purchase would set lifetime, cancel the live
    // subscription and stop all future billing.
    const { impl } = stubFetch({
      ...TOKEN,
      'POST https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature': {
        json: { verification_status: 'SUCCESS' },
      },
    })
    const invoice = JSON.stringify({
      id: 'WH-EVT-REC',
      event_type: 'PAYMENT.SALE.COMPLETED',
      create_time: '2026-01-01T00:00:00Z',
      resource: {
        id: 'SALE-1',
        custom_id: 'u1',
        billing_agreement_id: 'I-SUB1',
        invoice_id: 'CRED-starter',
      },
    })
    expect(await createPaypalProvider(ENV, impl).parseWebhook(invoice, PAYPAL_HEADERS))
      .toEqual({ type: 'ignored', eventId: 'WH-EVT-REC' })
  })
})

describe('invoice_id — unique per order, product id recoverable', () => {
  test('invoiceIdFor prefixes the product id and appends a UUID', () => {
    const a = invoiceIdFor('price_starter')
    const b = invoiceIdFor('price_starter')
    expect(a).toMatch(/^price_starter::[0-9a-f-]{36}$/)
    expect(a).not.toBe(b)
    expect(a.length).toBeLessThanOrEqual(127)
  })

  test('productIdFromInvoiceId splits the composed form', () => {
    expect(productIdFromInvoiceId('CRED-starter::9f4a1c60-1111-2222-3333-444455556666')).toBe('CRED-starter')
    // `::` inside a UUID? impossible; inside a product id? also impossible —
    // the separator is only ever ours.
    expect(productIdFromInvoiceId('pdt_123::x::y')).toBe('pdt_123')
  })

  test('a bare (pre-fix) invoice id still round-trips', () => {
    // Orders created before the uniqueness fix carry the bare product id, and
    // their captures/refunds can arrive for weeks afterwards.
    expect(productIdFromInvoiceId('CRED-starter')).toBe('CRED-starter')
    expect(productIdFromInvoiceId('::5f4a')).toBeNull() // empty prefix
    expect(productIdFromInvoiceId('')).toBeNull()
    expect(productIdFromInvoiceId(null)).toBeNull()
  })
})

describe('createPaypalProvider — composed invoice_id classification', () => {
  const EVENT_URL = 'POST https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature'

  test('a capture with "<productId>::<uuid>" and no purchase_units resolves the exact pack', async () => {
    const pack = creditPacks.find((p) => p.id === 'starter')!
    const original = pack.productIds.paypal
    pack.productIds.paypal = 'CRED-starter'
    try {
      const { impl } = stubFetch({ ...TOKEN, [EVENT_URL]: { json: { verification_status: 'SUCCESS' } } })
      const capture = JSON.stringify({
        id: 'WH-EVT-CAP3',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        create_time: '2026-01-01T00:00:00Z',
        resource: {
          id: 'CAP-3',
          custom_id: 'u1',
          // What PayPal actually echoes for an order we created: the suffix is
          // ours, the prefix is the product id.
          invoice_id: 'CRED-starter::7b1c2d3e-aaaa-bbbb-cccc-ddddeeeeffff',
          supplementary_data: { related_ids: { order_id: 'O-3' } },
        },
      })
      expect(await createPaypalProvider(ENV, impl).parseWebhook(capture, PAYPAL_HEADERS)).toEqual({
        type: 'credits.purchased',
        eventId: 'WH-EVT-CAP3',
        providerId: 'paypal',
        userId: 'u1',
        packId: 'starter',
        paymentRef: 'O-3',
      })
    } finally {
      pack.productIds.paypal = original
    }
  })

  test('an unknown product prefix stays a plain purchase instead of inventing a pack', async () => {
    const { impl } = stubFetch({ ...TOKEN, [EVENT_URL]: { json: { verification_status: 'SUCCESS' } } })
    const capture = JSON.stringify({
      id: 'WH-EVT-CAP4',
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      create_time: '2026-01-01T00:00:00Z',
      resource: { id: 'CAP-4', custom_id: 'u1', invoice_id: 'lifetime-tier::5f4a1c60-1111-2222-3333-444455556666' },
    })
    expect(await createPaypalProvider(ENV, impl).parseWebhook(capture, PAYPAL_HEADERS))
      .toMatchObject({ type: 'purchase.completed', productId: 'lifetime-tier', plan: null })
  })
})
