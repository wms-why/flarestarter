/**
 * The shared webhook route skeleton: status-code classification.
 *
 * The distinction this file exists for is the one a payment integration cannot
 * get wrong: **a vendor outage must answer 5xx so the vendor retries**, while a
 * forged delivery must answer 401/400 so it is discarded. PayPal is the awkward
 * case because verification needs an OAuth token first — a token-endpoint 5xx
 * means PayPal is down, not that the delivery is a forgery.
 */
import { describe, test, expect, beforeAll, afterEach, vi } from 'vitest'
import { applyMigrations } from '@/db/test-db'
import { env } from 'cloudflare:test'
import { createWebhookHandler } from './webhook-handler.server'

beforeAll(async () => {
  await applyMigrations(env.DB)
  env.BILLING_PROVIDERS = 'paypal'
  env.PAYPAL_CLIENT_ID = 'cid'
  env.PAYPAL_CLIENT_SECRET = 'csecret'
  env.PAYPAL_WEBHOOK_ID = 'WH-1'
  env.PAYPAL_ENV = 'sandbox'
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const PAYPAL_HEADERS = {
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api-m.sandbox.paypal.com/certs/x.pem',
  'paypal-transmission-id': 'trans-1',
  'paypal-transmission-sig': 'sig-1',
  'paypal-transmission-time': '2026-01-01T00:00:00Z',
}

const EVENT = JSON.stringify({
  id: 'WH-EVT-1',
  event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
  create_time: '2026-01-01T00:00:00Z',
  resource: { id: 'I-SUB1', plan_id: 'P-ABC', custom_id: 'u-webhook-test' },
})

function paypalRequest(headers: Record<string, string> = PAYPAL_HEADERS): Request {
  return new Request('https://app.test/api/webhooks/paypal', {
    method: 'POST',
    headers,
    body: EVENT,
  })
}

/** Stub the global fetch that `createPaypalProvider` captured. */
function stubPaypalFetch(handler: (url: string) => Response): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => handler(String(input))))
}

const tokenOk = () => new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 })

describe('webhook route classification', () => {
  test('a PayPal OAuth token 5xx is a 502 (vendor down → retry), not a 400 (drop the event)', async () => {
    stubPaypalFetch(() => new Response('{}', { status: 503 }))
    const res = await createWebhookHandler('paypal')({ request: paypalRequest() })
    expect(res.status).toBe(502)
  })

  test('a 5xx from verify-webhook-signature is also a 502', async () => {
    stubPaypalFetch((url) =>
      url.endsWith('/v1/oauth2/token') ? tokenOk() : new Response('{}', { status: 500 }),
    )
    const res = await createWebhookHandler('paypal')({ request: paypalRequest() })
    expect(res.status).toBe(502)
  })

  test('a failed verification verdict is a 400 — the delivery is not trusted', async () => {
    stubPaypalFetch((url) =>
      url.endsWith('/v1/oauth2/token')
        ? tokenOk()
        : new Response(JSON.stringify({ verification_status: 'FAILURE' }), { status: 200 }),
    )
    const res = await createWebhookHandler('paypal')({ request: paypalRequest() })
    expect(res.status).toBe(400)
  })

  test('missing signature headers are a 401, never a retry-happy 5xx', async () => {
    stubPaypalFetch(() => tokenOk())
    const res = await createWebhookHandler('paypal')({ request: paypalRequest({}) })
    expect(res.status).toBe(401)
  })

  test('an oversized body is refused before it is parsed', async () => {
    stubPaypalFetch(() => tokenOk())
    const res = await createWebhookHandler('paypal')({
      request: new Request('https://app.test/api/webhooks/paypal', {
        method: 'POST',
        headers: { 'content-length': '2000000' },
        body: EVENT,
      }),
    })
    expect(res.status).toBe(413)
  })
})
