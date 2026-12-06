import { describe, expect, test } from 'vitest'
import {
  MAX_CLOCK_SKEW_SECONDS,
  canonicalQuery,
  canonicalRequestString,
  hmacSha256Hex,
  randomRequestId,
  sha256Hex,
  signRequest,
} from './signature'

/**
 * The vector shared with the Rust side
 * (`apps/core/flarestarter-core/src/auth/signature.rs`, same values, same assertion).
 * If either implementation changes the canonical layout, both tests fail — which
 * is the only way two implementations of a signature format stay honest.
 */
const VECTOR = {
  secret: '0123456789abcdef0123456789abcdef',
  body: '{"kind":"noop"}',
  bodySha256: 'f6ff28cc6355a0d36a765bc4ae736d64a500d73580809483c41fe7ccf32d9742',
  timestamp: 1_767_225_600,
  requestId: '00112233445566778899aabbccddeeff',
  signature: '2a3bc94f47289f849d740f7ef7c09502f3d4c98610e8f116fd1d660b42892469',
  canonical:
    'v1\nPOST\n/api/v1/jobs\n\n1767225600\n00112233445566778899aabbccddeeff\n' +
    'f6ff28cc6355a0d36a765bc4ae736d64a500d73580809483c41fe7ccf32d9742',
}

describe('the shared Rust/TS vector', () => {
  test('canonical string matches the Rust side byte for byte', async () => {
    expect(await sha256Hex(VECTOR.body)).toBe(VECTOR.bodySha256)
    expect(
      canonicalRequestString({
        method: 'POST',
        path: '/api/v1/jobs',
        timestamp: VECTOR.timestamp,
        requestId: VECTOR.requestId,
        bodySha256: VECTOR.bodySha256,
      }),
    ).toBe(VECTOR.canonical)
  })

  test('signature matches the Rust side', async () => {
    expect(await hmacSha256Hex(VECTOR.secret, VECTOR.canonical)).toBe(VECTOR.signature)
    const headers = await signRequest(VECTOR.secret, {
      method: 'POST',
      path: '/api/v1/jobs',
      body: VECTOR.body,
      timestamp: VECTOR.timestamp,
      requestId: VECTOR.requestId,
    })
    expect(headers).toEqual({
      'x-signature': `v1=${VECTOR.signature}`,
      'x-timestamp': String(VECTOR.timestamp),
      'x-request-id': VECTOR.requestId,
    })
  })
})

describe('canonicalRequestString', () => {
  test('is LF-joined with no trailing newline', () => {
    const canonical = canonicalRequestString({
      method: 'get',
      path: '/healthz',
      timestamp: 1,
      requestId: 'id',
      bodySha256: 'h',
    })
    expect(canonical).toBe('v1\nGET\n/healthz\n\n1\nid\nh')
    expect(canonical.endsWith('\n')).toBe(false)
  })

  test('the method is uppercased and a missing leading slash is added', () => {
    expect(
      canonicalRequestString({
        method: 'post',
        path: 'api/v1/jobs',
        query: 'a=1',
        timestamp: 1,
        requestId: 'id',
        bodySha256: 'h',
      }),
    ).toBe('v1\nPOST\n/api/v1/jobs\na=1\n1\nid\nh')
  })

  test('an empty body signs the sha256 of the empty input', async () => {
    expect(await sha256Hex()).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    // undefined, null and b'' are the same request as far as the body hash goes.
    expect(await sha256Hex(new Uint8Array(0))).toBe(await sha256Hex(undefined))
  })
})

describe('canonicalQuery', () => {
  test('sorts by key and drops undefined/null', () => {
    expect(canonicalQuery({ status: 'pending', limit: 5, cursor: undefined, x: null })).toBe(
      'limit=5&status=pending',
    )
  })

  test('RFC 3986 encoding: !\'()* and space are escaped, ~ is not', () => {
    expect(canonicalQuery({ q: "a b!(c)*d~" })).toBe(
      'q=a%20b%21%28c%29%2Ad~',
    )
  })

  test('booleans and numbers are stringified', () => {
    expect(canonicalQuery({ a: true, b: false, c: 0 })).toBe('a=true&b=false&c=0')
  })
})

describe('randomRequestId', () => {
  test('is 32 lowercase hex chars and never repeats', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 200; i += 1) {
      const id = randomRequestId()
      expect(id).toMatch(/^[0-9a-f]{32}$/)
      expect(ids.has(id)).toBe(false)
      ids.add(id)
    }
  })
})

test('the client and the core agree on the replay window', () => {
  // The Rust side reads the same number from [http] max_clock_skew_seconds and
  // remembers each request id for twice this long.
  expect(MAX_CLOCK_SKEW_SECONDS).toBe(300)
})
