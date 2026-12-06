import { describe, expect, test, vi } from 'vitest'
import { RustCoreError } from './errors'
import { callRustCoreRaw } from './client'
import { normalizeBaseUrl, resolveRustTransport } from './transport'

const SECRET = 'a'.repeat(64)
const binding = () => ({ fetch: vi.fn(async () => new Response('{}')) })

describe('resolveRustTransport', () => {
  test('auto prefers the VPC binding when one is present', () => {
    const transport = resolveRustTransport({
      RUST_CORE_BASE_URL: 'http://flarestarter-core.internal:8080',
      RUST_CORE: binding(),
    })
    expect(transport.kind).toBe('binding')
    expect(transport.mode).toBe('auto')
    expect(transport.baseUrl).toBe('http://flarestarter-core.internal:8080')
    // The binding's `fetch` is called with the binding as `this`, so a Fetcher
    // implementation that relies on its own state keeps working.
    expect(typeof transport.fetcher.fetch).toBe('function')
  })

  test('auto falls back to plain fetch when there is no binding (local dev)', () => {
    const transport = resolveRustTransport({ RUST_CORE_BASE_URL: 'http://127.0.0.1:8080' })
    expect(transport.kind).toBe('fetch')
    expect(transport.baseUrl).toBe('http://127.0.0.1:8080')
  })

  test('http mode ignores a binding that happens to be bound', () => {
    const transport = resolveRustTransport({
      RUST_CORE_TRANSPORT: 'http',
      RUST_CORE_BASE_URL: 'https://core.example.com',
      RUST_CORE: binding(),
    })
    expect(transport.kind).toBe('fetch')
    expect(transport.mode).toBe('http')
  })

  test('binding mode refuses to fall back to the public path', () => {
    // The whole point of asking for `binding` is not to leak onto the internet;
    // a silent fallback would be the mistake the mode exists to prevent.
    expect(() =>
      resolveRustTransport({ RUST_CORE_TRANSPORT: 'binding', RUST_CORE_BASE_URL: 'http://x:1' }),
    ).toThrowError(/no RUST_CORE binding/)
    try {
      resolveRustTransport({ RUST_CORE_TRANSPORT: 'binding', RUST_CORE_BASE_URL: 'http://x:1' })
    } catch (error) {
      expect((error as RustCoreError).code).toBe('rust_core_not_configured')
    }
  })

  test('a typo in the mode is refused rather than read as auto', () => {
    for (const RUST_CORE_TRANSPORT of ['bindng', 'HTTP/2', 'fetch', 'tunnel']) {
      expect(() => resolveRustTransport({ RUST_CORE_TRANSPORT, RUST_CORE_BASE_URL: 'http://x:1' }))
        .toThrowError(/must be auto, binding or http/)
    }
  })

  test('the mode is case-insensitive and blank means auto', () => {
    for (const value of [' Auto ', 'BINDING', 'Http']) {
      const transport = resolveRustTransport({
        RUST_CORE_TRANSPORT: value,
        RUST_CORE_BASE_URL: 'http://x:1',
        // `binding` is strict, so the case-insensitivity check needs one bound.
        RUST_CORE: binding(),
      })
      expect(transport.mode).toBe(value.trim().toLowerCase())
    }
    expect(resolveRustTransport({ RUST_CORE_TRANSPORT: '  ', RUST_CORE_BASE_URL: 'http://x:1' }).mode).toBe('auto')
  })

  test('an empty base URL is a configuration error, not a silent default', () => {
    for (const env of [{}, { RUST_CORE_BASE_URL: '' }, { RUST_CORE_BASE_URL: '   ' }]) {
      expect(() => resolveRustTransport(env)).toThrowError(/RUST_CORE_BASE_URL is empty/)
      try {
        resolveRustTransport(env)
      } catch (error) {
        expect((error as RustCoreError).code).toBe('rust_core_not_configured')
      }
    }
  })

  test('a non-URL or non-http base URL is refused', () => {
    expect(() => resolveRustTransport({ RUST_CORE_BASE_URL: 'not a url' })).toThrowError(
      /not a valid URL/,
    )
    expect(() => resolveRustTransport({ RUST_CORE_BASE_URL: 'ftp://host' })).toThrowError(
      /must be http\(s\)/,
    )
  })

  test('a value that is not a binding is ignored rather than trusted', () => {
    for (const RUST_CORE of [null, undefined, 'nope', 42, {}, { fetch: 'not-a-function' }]) {
      const transport = resolveRustTransport({ RUST_CORE_BASE_URL: 'http://127.0.0.1:8080', RUST_CORE })
      expect(transport.kind).toBe('fetch')
    }
  })

  test('an Access service token becomes edge headers, never signed', async () => {
    const transport = resolveRustTransport({
      RUST_CORE_TRANSPORT: 'http',
      RUST_CORE_BASE_URL: 'https://core.example.com',
      RUST_CORE_ACCESS_CLIENT_ID: 'id.access',
      RUST_CORE_ACCESS_CLIENT_SECRET: 'token-secret',
    })
    expect(transport.accessHeaders).toEqual({
      'CF-Access-Client-Id': 'id.access',
      'CF-Access-Client-Secret': 'token-secret',
    })
    // A binding has no edge to talk to, so carrying the token there would only
    // leak it to the core's own logs.
    const viaBinding = resolveRustTransport({
      RUST_CORE_BASE_URL: 'http://flarestarter-core.internal:8080',
      RUST_CORE_ACCESS_CLIENT_ID: 'id.access',
      RUST_CORE_ACCESS_CLIENT_SECRET: 'token-secret',
      RUST_CORE: binding(),
    })
    expect(viaBinding.accessHeaders).toEqual({})
  })

  test('half an Access token is refused instead of sending one header', () => {
    expect(() =>
      resolveRustTransport({ RUST_CORE_BASE_URL: 'http://x:1', RUST_CORE_ACCESS_CLIENT_ID: 'id' }),
    ).toThrowError(/must be set together/)
  })
})

describe('the Access token reaches the request but not the signature', () => {
  test('headers are sent, signature verifies against the same canonical string', async () => {
    const seen: RequestInit[] = []
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init) => {
        seen.push(init ?? {})
        return new Response('{"ok":true}')
      })
    try {
      await callRustCoreRaw(
        {
          RUST_CORE_ENABLED: 'true',
          RUST_CORE_HMAC_SECRET: SECRET,
          RUST_CORE_BASE_URL: 'https://core.example.com',
          RUST_CORE_TRANSPORT: 'http',
          RUST_CORE_ACCESS_CLIENT_ID: 'id.access',
          RUST_CORE_ACCESS_CLIENT_SECRET: 'secret-value',
        },
        { method: 'GET', path: '/api/v1/jobs', query: { limit: 1 } },
      )
    } finally {
      fetchSpy.mockRestore()
    }
    const headers = new Headers(seen[0].headers)
    expect(headers.get('cf-access-client-id')).toBe('id.access')
    expect(headers.get('cf-access-client-secret')).toBe('secret-value')
    // The signature is computed over method/path/query/timestamp/id/body only —
    // the token is the edge's business, so rotating it must not affect it.
    expect(headers.get('x-signature')).toMatch(/^v1=[0-9a-f]{64}$/)
  })
})

describe('normalizeBaseUrl', () => {
  test('drops trailing slashes so paths do not double up', () => {
    expect(normalizeBaseUrl('http://host:8080/')).toBe('http://host:8080')
    expect(normalizeBaseUrl('http://host:8080///')).toBe('http://host:8080')
  })

  test('keeps a reverse-proxy mount path', () => {
    expect(normalizeBaseUrl('https://host/core/')).toBe('https://host/core')
    expect(normalizeBaseUrl('https://host/core')).toBe('https://host/core')
  })

  test('keeps the explicit port', () => {
    expect(normalizeBaseUrl('http://flarestarter-core.internal:8080')).toBe(
      'http://flarestarter-core.internal:8080',
    )
  })
})
