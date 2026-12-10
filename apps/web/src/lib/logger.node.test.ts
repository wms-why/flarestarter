/**
 * The logger's contract: one JSON line per event, credentials redacted, errors
 * serialised, and never a throw.
 *
 * These tests read the produced *string* rather than spying on `console`: the
 * line format is what Cloudflare Workers Logs indexes, so it is the thing worth
 * pinning.
 */
import { describe, expect, test } from 'vitest'
import { REDACTED, createLogger, formatLogLine, isSensitiveKey, redactMeta } from './logger'

function parse(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>
}

describe('formatLogLine', () => {
  test('emits one JSON object with level, scope, msg and an ISO timestamp', () => {
    const line = parse(formatLogLine('info', 'cron', 'cleanup done'))
    expect(line.level).toBe('info')
    expect(line.scope).toBe('cron')
    expect(line.msg).toBe('cleanup done')
    expect(typeof line.ts).toBe('string')
    expect(Number.isNaN(Date.parse(line.ts as string))).toBe(false)
  })

  test('merges metadata as top-level fields', () => {
    const line = parse(formatLogLine('warn', 'billing', 'retry', { attempt: 2, provider: 'stripe' }))
    expect(line.attempt).toBe(2)
    expect(line.provider).toBe('stripe')
  })

  test('metadata cannot overwrite the fixed fields', () => {
    const line = parse(formatLogLine('error', 'billing', 'boom', { level: 'debug', msg: 'nope' }))
    expect(line.level).toBe('error')
    expect(line.msg).toBe('boom')
  })

  test('a line is a single line — newlines in the message are escaped by JSON', () => {
    const text = formatLogLine('error', 'billing', 'first\nsecond')
    expect(text.includes('\n')).toBe(false)
    expect(parse(text).msg).toBe('first\nsecond')
  })
})

describe('error serialization', () => {
  test('an Error keeps its name and message instead of becoming {}', () => {
    const err = new TypeError('bad input')
    const line = parse(formatLogLine('error', 'billing', 'failed', { error: err }))
    expect(line.error).toMatchObject({ name: 'TypeError', message: 'bad input' })
  })

  test('nested errors inside objects and arrays are serialised too', () => {
    const line = parse(
      formatLogLine('error', 'billing', 'failed', {
        results: [{ error: new RangeError('too big') }],
      }),
    )
    expect(line.results).toEqual([{ error: expect.objectContaining({ name: 'RangeError', message: 'too big' }) }])
  })

  test('a circular reference degrades instead of throwing', () => {
    const meta: Record<string, unknown> = { name: 'loop' }
    meta.self = meta
    const line = parse(formatLogLine('info', 'test', 'circular', meta))
    expect(line.self).toBe('[circular]')
  })

  test('bigint and Date serialise to readable strings', () => {
    const line = parse(formatLogLine('info', 'test', 'values', { n: 10n, at: new Date(0) }))
    expect(line.n).toBe('10')
    expect(line.at).toBe('1970-01-01T00:00:00.000Z')
  })
})

describe('redaction', () => {
  test('sensitive key names are matched case-insensitively and across spellings', () => {
    for (const key of [
      'secret',
      'BETTER_AUTH_SECRET',
      'token',
      'accessToken',
      'password',
      'authorization',
      'Cookie',
      'apiKey',
      'api_key',
      'privateKey',
      'private_key',
      'signature',
      'x-api-key',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true)
    }
    for (const key of ['email', 'userId', 'status', 'provider', 'count']) {
      expect(isSensitiveKey(key), key).toBe(false)
    }
  })

  test('values are redacted at every depth, including inside arrays and headers', () => {
    const line = parse(
      formatLogLine('info', 'auth', 'session', {
        apiKey: 'sk_live_123',
        nested: { SESSION_TOKEN: 'abc', ok: 'visible' },
        list: [{ password: 'hunter2' }, 'plain'],
        headers: new Headers({ authorization: 'Bearer xyz', 'content-type': 'application/json' }),
      }),
    )
    expect(line.apiKey).toBe(REDACTED)
    expect(line.nested).toEqual({ SESSION_TOKEN: REDACTED, ok: 'visible' })
    expect(line.list).toEqual([{ password: REDACTED }, 'plain'])
    expect(line.headers).toEqual({ authorization: REDACTED, 'content-type': 'application/json' })
  })

  test('the raw secret never appears anywhere in the line', () => {
    const text = formatLogLine('error', 'billing', 'checkout failed', {
      provider: 'stripe',
      error: { message: 'card declined', secret: 'whsec_verysecret' },
    })
    expect(text.includes('whsec_verysecret')).toBe(false)
  })

  test('redactMeta leaves non-sensitive fields untouched', () => {
    expect(redactMeta({ userId: 'u1', count: 3, ok: true })).toEqual({ userId: 'u1', count: 3, ok: true })
  })
})

describe('createLogger', () => {
  test('writes the scope it was created with, and children namespace it', () => {
    const lines: string[] = []
    const realLog = console.log
    console.log = (line: unknown) => {
      lines.push(String(line))
    }
    try {
      const log = createLogger('billing')
      log.info('start')
      log.child('webhook').info('verified')
    } finally {
      console.log = realLog
    }
    expect(lines.map((l) => parse(l).scope)).toEqual(['billing', 'billing:webhook'])
  })

  test('each level goes to its matching console method', () => {
    const seen: string[] = []
    const real = { log: console.log, warn: console.warn, error: console.error }
    console.log = (l: unknown) => seen.push(`log:${parse(String(l)).level as string}`)
    console.warn = (l: unknown) => seen.push(`warn:${parse(String(l)).level as string}`)
    console.error = (l: unknown) => seen.push(`error:${parse(String(l)).level as string}`)
    try {
      const log = createLogger('test')
      log.debug('d')
      log.info('i')
      log.warn('w')
      log.error('e')
    } finally {
      console.log = real.log
      console.warn = real.warn
      console.error = real.error
    }
    expect(seen).toEqual(['log:debug', 'log:info', 'warn:warn', 'error:error'])
  })
})
