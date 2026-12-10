/**
 * The TypeScript half of the TS ↔ Rust wire-contract gate.
 *
 * `apps/core/flarestarter-core/tests/fixtures/wire-contract.json` is the single
 * canonical description of the JSON both sides exchange. The Rust test serialises
 * the real structs and asserts they match it; this test does the other half:
 *
 *   1. every canonical payload validates against a Zod schema that mirrors
 *      `api.ts` / `errors.ts` (the types alone vanish at runtime, so a `null` vs
 *      `undefined` mismatch or a renamed key would otherwise surface as an empty
 *      admin page);
 *   2. the schema declares exactly the fields the fixture has, so a new Rust
 *      field cannot slip past the Worker's types unnoticed;
 *   3. the client classifies the three failures that have no envelope — 501
 *      (`not_implemented`), a `/healthz` 503 with `database: 'error'`, and Axum's
 *      empty-bodied 408 — instead of calling them protocol errors.
 *
 * Editing the fixture is a contract change: both tests move together.
 */
import { describe, expect, test } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { callRustCore, type RustClientEnv } from './client'
import { RustCoreError, RUST_CORE_WIRE_CODES, asRustErrorCode } from './errors'
import type { RustJson } from './api'

const FIXTURE_PATH = path.join(
  process.cwd(),
  '..',
  'core',
  'flarestarter-core',
  'tests',
  'fixtures',
  'wire-contract.json',
)

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>

// ---------------------------------------------------------------------------
// Schemas mirroring src/features/rust/api.ts
// ---------------------------------------------------------------------------

/** RFC 3339 with an offset, as `chrono` serialises `DateTime<Utc>`. */
const timestamp = z.iso.datetime()

/** The recursive JSON value `payload` is documented to be. */
const rustJson: z.ZodType<RustJson> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(rustJson),
    z.record(z.string(), rustJson),
  ]),
)

const jobSchema = z.object({
  id: z.string(),
  kind: z.string(),
  reference: z.string().nullable(),
  status: z.enum(['pending', 'sending', 'succeeded', 'failed']),
  attempts: z.number().int().nonnegative(),
  max_attempts: z.number().int().positive(),
  payload: rustJson.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
  next_attempt_at: timestamp,
  lease_expires_at: timestamp.nullable(),
  last_error: z.string().nullable(),
  error_code: z.string().nullable(),
  finished_at: timestamp.nullable(),
})

const attemptSchema = z.object({
  id: z.string(),
  job_id: z.string(),
  attempt: z.number().int().positive(),
  started_at: timestamp,
  finished_at: timestamp,
  outcome: z.string(),
  detail: z.string().nullable(),
})

const jobViewSchema = jobSchema.extend({ attempt_log: z.array(attemptSchema) })

const healthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  uptime_seconds: z.number().int().nonnegative(),
  database: z.enum(['ok', 'error']),
  object_store: z.boolean(),
  job_kinds: z.array(z.string()),
})

const objectMetaSchema = z.object({
  key: z.string(),
  content_type: z.string(),
  size: z.number().int().nonnegative(),
  // 64 lowercase hex characters, as `sha2` formats it.
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  created_at: timestamp,
  url: z.string(),
})

const queueStatsSchema = z.object({
  pending: z.number().int().nonnegative(),
  sending: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
})

const errorEnvelopeSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
})

/**
 * Payloads whose schema must declare exactly the fields the fixture has.
 *
 * `job` and `job_view` are the same Rust struct (flattened), so they are listed
 * separately: the flattened shape is the one the Worker's `RustJobWithAttempts`
 * promises, and it is the shape that used to be typed wrong.
 */
const CONTRACTS: { key: string; schema: z.ZodObject<z.ZodRawShape> }[] = [
  { key: 'version', schema: z.object({ version: z.string() }) },
  { key: 'health_ok', schema: healthSchema },
  { key: 'health_degraded', schema: healthSchema },
  { key: 'job', schema: jobSchema },
  { key: 'job_view', schema: jobViewSchema },
  {
    key: 'enqueue_response',
    schema: z.object({ job: jobSchema, duplicate: z.boolean() }),
  },
  { key: 'list_jobs_response', schema: z.object({ jobs: z.array(jobSchema) }) },
  { key: 'queue_stats', schema: queueStatsSchema },
  { key: 'object_meta', schema: objectMetaSchema },
  { key: 'list_objects_response', schema: z.object({ objects: z.array(objectMetaSchema) }) },
  { key: 'error_envelope', schema: errorEnvelopeSchema },
]

describe('canonical payloads match the Worker-side schemas', () => {
  for (const { key, schema } of CONTRACTS) {
    test(key, () => {
      const payload = fixture[key]
      expect(payload, `fixture is missing "${key}"`).toBeDefined()

      const parsed = schema.safeParse(payload)
      expect(
        parsed.error?.issues ?? [],
        `"${key}" does not match the Worker's schema (apps/web/src/features/rust/api.ts)`,
      ).toEqual([])

      // Both directions: the fixture is canonical, so a field the schema does
      // not declare would be silently dropped by the Worker's readers.
      expect(Object.keys(schema.shape).sort()).toEqual(Object.keys(payload as object).sort())
    })
  }
})

test('the health payload is the one the Rust HealthBody sends', () => {
  // Both status values exist, and `degraded` always pairs with `database: error`
  // — that pairing is what the client maps to `storage_unavailable`.
  for (const key of ['health_ok', 'health_degraded']) {
    const health = healthSchema.parse(fixture[key])
    expect(health.status === 'degraded').toBe(health.database === 'error')
    expect(health.job_kinds.length).toBeGreaterThan(0)
  }
})

test('error codes on the wire are exactly the ones the client branches on', () => {
  expect([...(fixture.error_codes as string[])].sort()).toEqual([...RUST_CORE_WIRE_CODES].sort())
  // A code Rust never emits must not be treated as known.
  expect(asRustErrorCode('forbidden')).toBe('internal_error')
  expect(asRustErrorCode('rate_limited')).toBe('internal_error')
  expect(asRustErrorCode('not_implemented')).toBe('not_implemented')
})

// ---------------------------------------------------------------------------
// Client error mapping (the reasons `responseError()` exists)
// ---------------------------------------------------------------------------

const SECRET = '0123456789abcdef0123456789abcdef'
const BASE = 'http://flarestarter-core.internal:8080'

/** A stand-in for the Workers VPC binding: answers whatever `respond` returns. */
function env(respond: () => Response): RustClientEnv {
  const fetchImpl = async () => respond()
  return {
    RUST_CORE_ENABLED: 'true',
    RUST_CORE_BASE_URL: BASE,
    RUST_CORE_HMAC_SECRET: SECRET,
    RUST_CORE: { fetch: fetchImpl },
  }
}

async function failure(respond: () => Response): Promise<RustCoreError> {
  try {
    await callRustCore(env(respond), { path: '/healthz' })
  } catch (error) {
    if (error instanceof RustCoreError) return error
    throw error
  }
  throw new Error('expected a RustCoreError')
}

describe('client error mapping', () => {
  test('501 with an envelope becomes not_implemented', async () => {
    const error = await failure(
      () => new Response(JSON.stringify(fixture.error_envelope), { status: 501 }),
    )
    expect(error.code).toBe('not_implemented')
    expect(error.status).toBe(501)
  })

  test('a /healthz 503 with database: error becomes storage_unavailable', async () => {
    const error = await failure(
      () => new Response(JSON.stringify(fixture.health_degraded), { status: 503 }),
    )
    expect(error.code).toBe('storage_unavailable')
    expect(error.status).toBe(503)
    expect(error.message).toContain('degraded')
  })

  test('a 503 with no body is still a storage outage, not a protocol error', async () => {
    const error = await failure(() => new Response('', { status: 503 }))
    expect(error.code).toBe('storage_unavailable')
  })

  test('a 408 with an empty body becomes rust_core_timeout', async () => {
    // Axum's TimeoutLayer answers 408 with no body at all.
    const error = await failure(() => new Response('', { status: 408 }))
    expect(error.code).toBe('rust_core_timeout')
    expect(error.status).toBe(408)
  })

  test('a non-JSON failure stays rust_core_bad_response', async () => {
    const error = await failure(() => new Response('<html>502 Bad Gateway</html>', { status: 502 }))
    expect(error.code).toBe('rust_core_bad_response')
    expect(error.status).toBe(502)
  })

  test('a successful health payload parses (the happy path of the same call)', async () => {
    const health = await callRustCore<unknown>(env(() => new Response(JSON.stringify(fixture.health_ok), { status: 200 })), {
      path: '/healthz',
    })
    expect(healthSchema.parse(health)).toMatchObject({ status: 'ok', database: 'ok' })
  })
})
