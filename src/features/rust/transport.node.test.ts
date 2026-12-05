import { describe, expect, test } from 'vitest'
import { RustCoreError } from './errors'
import { normalizeBaseUrl, resolveRustTransport } from './transport'

describe('resolveRustTransport', () => {
  test('prefers the VPC binding when one is present', () => {
    const binding = { fetch: async () => new Response('{}') }
    const transport = resolveRustTransport({
      RUST_CORE_BASE_URL: 'http://flarestarter-core.internal:8080',
      RUST_CORE: binding,
    })
    expect(transport.kind).toBe('binding')
    expect(transport.baseUrl).toBe('http://flarestarter-core.internal:8080')
    // The binding's `fetch` is called with the binding as `this`, so a Fetcher
    // implementation that relies on its own state keeps working.
    expect(typeof transport.fetcher.fetch).toBe('function')
  })

  test('falls back to plain fetch when there is no binding (local dev)', () => {
    const transport = resolveRustTransport({ RUST_CORE_BASE_URL: 'http://127.0.0.1:8080' })
    expect(transport.kind).toBe('fetch')
    expect(transport.baseUrl).toBe('http://127.0.0.1:8080')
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
