import { describe, expect, test } from 'vitest'
import { callRustCore, callRustCoreRaw } from './client'
import { RustCoreError } from './errors'
import { canonicalRequestString, hmacSha256Hex, sha256Hex } from './signature'

const SECRET = '0123456789abcdef0123456789abcdef'
const BASE = 'http://flarestarter-core.internal:8080'

interface Captured {
  url: string
  init: RequestInit
}

/** A stand-in for the Workers VPC binding: records the call, answers `body`. */
function binding(response: () => Response, captured: Captured[] = []) {
  return {
    fetched: captured,
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(url), init: init ?? {} })
      return response()
    },
  }
}

function env(RUST_CORE: unknown, extra: Record<string, string> = {}) {
  return {
    RUST_CORE_ENABLED: 'true',
    RUST_CORE_BASE_URL: BASE,
    RUST_CORE_HMAC_SECRET: SECRET,
    RUST_CORE,
    ...extra,
  }
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>
}

/** Re-derive the signature from what was actually sent. */
async function verify(captured: Captured, secret = SECRET): Promise<boolean> {
  const url = new URL(captured.url)
  const body = captured.init.body
  const text =
    body === undefined
      ? ''
      : typeof body === 'string'
        ? body
        : new TextDecoder().decode(body as Uint8Array)
  const headers = headersOf(captured.init)
  const canonical = canonicalRequestString({
    method: captured.init.method ?? 'GET',
    path: url.pathname,
    query: url.search.replace(/^\?/, ''),
    timestamp: Number(headers['x-timestamp']),
    requestId: headers['x-request-id'],
    bodySha256: await sha256Hex(text),
  })
  return headers['x-signature'] === `v1=${await hmacSha256Hex(secret, canonical)}`
}

describe('callRustCore', () => {
  test('signs exactly the URL and body it sends', async () => {
    const captured: Captured[] = []
    const response = binding(
      () =>
        new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      captured,
    )

    const result = await callRustCore<{ jobs: unknown[] }>(env(response), {
      path: '/api/v1/jobs',
      query: { status: 'pending', limit: 5 },
    })

    expect(result).toEqual({ jobs: [] })
    expect(captured).toHaveLength(1)
    expect(captured[0].url).toBe(`${BASE}/api/v1/jobs?limit=5&status=pending`)
    expect(captured[0].init.method).toBe('GET')
    expect(captured[0].init.body).toBeUndefined()
    expect(await verify(captured[0])).toBe(true)
  })

  test('serialises a JSON body once, and signs those bytes', async () => {
    const captured: Captured[] = []
    const response = binding(
      () => new Response(JSON.stringify({ job: { id: 'j1' }, duplicate: false }), { status: 201 }),
      captured,
    )

    await callRustCore(env(response), {
      method: 'POST',
      path: '/api/v1/jobs',
      body: { kind: 'noop', payload: { n: 1 } },
    })

    expect(headersOf(captured[0].init)['content-type']).toBe('application/json')
    const sent = new TextDecoder().decode(captured[0].init.body as Uint8Array)
    expect(sent).toBe('{"kind":"noop","payload":{"n":1}}')
    expect(await verify(captured[0])).toBe(true)
    // A tampered body invalidates the signature the core would check.
    expect(
      await verify({ ...captured[0], init: { ...captured[0].init, body: '{"kind":"nope"}' } }),
    ).toBe(false)
  })

  test('uploads raw bytes with the caller content type', async () => {
    const captured: Captured[] = []
    const response = binding(
      () => new Response(JSON.stringify({ key: 'a/b.png' }), { status: 201 }),
      captured,
    )
    const bytes = new Uint8Array([1, 2, 3])

    await callRustCore(env(response), {
      method: 'PUT',
      path: '/api/v1/objects/a/b.png',
      rawBody: bytes,
      contentType: 'image/png',
    })

    expect(headersOf(captured[0].init)['content-type']).toBe('image/png')
    // A copy, not the caller's view: what we signed is what we send.
    expect(Array.from(captured[0].init.body as Uint8Array)).toEqual([1, 2, 3])
    expect(captured[0].init.body).not.toBe(bytes)
    expect(await verify(captured[0])).toBe(true)
  })

  test('a 204 has no payload to parse', async () => {
    const response = binding(() => new Response(null, { status: 204 }))
    await expect(
      callRustCore(env(response), { method: 'DELETE', path: '/api/v1/objects/a.png' }),
    ).resolves.toBeUndefined()
  })

  test('a fresh request id and timestamp per call', async () => {
    const captured: Captured[] = []
    const response = binding(() => new Response('{}', { status: 200 }), captured)
    const e = env(response)
    await callRustCore(e, { path: '/healthz' })
    await callRustCore(e, { path: '/healthz' })
    const first = headersOf(captured[0].init)
    const second = headersOf(captured[1].init)
    expect(first['x-request-id']).not.toBe(second['x-request-id'])
    expect(first['x-signature']).not.toBe(second['x-signature'])
  })
})

describe('failures are classified, not stringified', () => {
  test('the core error envelope becomes the caller-facing code', async () => {
    const captured: Captured[] = []
    const response = binding(
      () =>
        new Response(JSON.stringify({ error: { code: 'not_found', message: 'job not found' } }), {
          status: 404,
        }),
      captured,
    )
    const error = await callRustCore(env(response), { path: '/api/v1/jobs/nope' }).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(RustCoreError)
    expect((error as RustCoreError).code).toBe('not_found')
    expect((error as RustCoreError).status).toBe(404)
    // The request was still signed — a 404 is not a reason to send an unsigned probe.
    expect(await verify(captured[0])).toBe(true)
  })

  test('an unknown code is folded into internal_error', async () => {
    const response = binding(
      () => new Response(JSON.stringify({ error: { code: 'wat', message: 'x' } }), { status: 500 }),
    )
    const error = await callRustCore(env(response), { path: '/healthz' }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('internal_error')
  })

  test('a non-JSON failure (tunnel 502 page) is rust_core_bad_response', async () => {
    const response = binding(() => new Response('<html>bad gateway</html>', { status: 502 }))
    const error = await callRustCore(env(response), { path: '/healthz' }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('rust_core_bad_response')
    expect((error as RustCoreError).status).toBe(502)
  })

  test('a transport failure is rust_core_unreachable', async () => {
    const response = {
      fetch: async () => {
        throw new TypeError('network connection lost')
      },
    }
    const error = await callRustCore(env(response), { path: '/healthz' }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('rust_core_unreachable')
    expect((error as RustCoreError).message).toContain('network connection lost')
  })

  test('an aborted request is rust_core_timeout, not unreachable', async () => {
    const response = {
      fetch: async () => {
        const error = new Error('The operation was aborted due to timeout')
        error.name = 'TimeoutError'
        throw error
      },
    }
    const error = await callRustCore(env(response), { path: '/healthz' }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('rust_core_timeout')
    expect((error as RustCoreError).message).toContain('10000ms')
  })

  test('the timeout is configurable', async () => {
    let seen: AbortSignal | undefined
    const response = {
      fetch: async (_url: string, init?: RequestInit) => {
        seen = init?.signal ?? undefined
        return new Response('{}')
      },
    }
    await callRustCoreRaw(env(response, { RUST_CORE_TIMEOUT_MS: '1500' }), { path: '/healthz' })
    expect(seen).toBeInstanceOf(AbortSignal)
  })
})

describe('configuration is refused before a request leaves the isolate', () => {
  test('a missing secret names the fix', async () => {
    const error = await callRustCore(env(undefined, { RUST_CORE_HMAC_SECRET: '' }), {
      path: '/healthz',
    }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('rust_core_not_configured')
    expect((error as RustCoreError).message).toContain('RUST_CORE_HMAC_SECRET is empty')
  })

  test('a secret under 32 characters is refused rather than used', async () => {
    const error = await callRustCore(env(undefined, { RUST_CORE_HMAC_SECRET: 'too-short' }), {
      path: '/healthz',
    }).catch((e) => e)
    expect((error as RustCoreError).code).toBe('rust_core_not_configured')
    expect((error as RustCoreError).message).toContain('shorter than 32 characters')
  })
})
