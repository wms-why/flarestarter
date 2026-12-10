/**
 * Typed wrappers over the Rust core's HTTP surface.
 *
 * This file *is* the wire contract on the Worker side. It mirrors
 * `apps/core/flarestarter-core/src/api/mod.rs` field for field; the Rust structs are
 * the source of truth and the doc page (`/docs/platform/rust-core`) lists both
 * sides side by side. Adding a field to a Rust response is safe (these types
 * ignore what they do not know); removing or renaming one is a breaking change
 * and needs both halves edited together.
 *
 * Two rules that are easy to get wrong from here:
 *
 *   - Ties to `Turso`, not to the Worker's D1. Nothing in this file touches
 *     `env.DB`; job state lives in the core's libSQL database, object bytes in
 *     R2. If a byte of state needs to be read on both sides, that is a design
 *     smell, not a missing wrapper.
 *   - `payload` is opaque JSON. The core stores and hands it back; it never
 *     interprets it except in a handler you registered, so the Worker owns the
 *     payload schema.
 */
import { callRustCore, callRustCoreRaw, type RustClientEnv, type RustRequest } from './client'

/**
 * A JSON value, spelled out rather than `unknown`.
 *
 * Server functions cross a serialisation boundary that TanStack type-checks, so
 * `unknown` is rejected there. The Rust side stores and returns the payload
 * verbatim; the shape is the caller's business, not this module's.
 */
export type RustJson = string | number | boolean | null | RustJson[] | { [key: string]: RustJson }

/** Job lifecycle. `sending` is a lease held by a consumer, not a terminal state. */
export type RustJobStatus = 'pending' | 'sending' | 'succeeded' | 'failed'

export interface RustJob {
  id: string
  /** Handler name registered in the core (`noop`, `echo`, or one of yours). */
  kind: string
  /** Caller idempotency key; a repeat returns the original job. */
  reference: string | null
  status: RustJobStatus
  attempts: number
  max_attempts: number
  /** Opaque JSON, whatever the enqueue sent. */
  payload: RustJson | null
  /** RFC 3339, millisecond precision, UTC. */
  created_at: string
  updated_at: string
  next_attempt_at: string
  lease_expires_at: string | null
  last_error: string | null
  error_code: string | null
  finished_at: string | null
}

export interface RustJobAttempt {
  id: string
  job_id: string
  attempt: number
  started_at: string
  finished_at: string
  /** `succeeded` | `temporary_failure` | `permanent_failure` */
  outcome: string
  detail: string | null
}

export interface RustJobWithAttempts extends RustJob {
  attempt_log: RustJobAttempt[]
}

export interface RustQueueStats {
  pending: number
  sending: number
  succeeded: number
  failed: number
}

export interface RustHealth {
  /** `degraded` when the database probe failed — the body then also says `database: 'error'`. */
  status: 'ok' | 'degraded'
  version: string
  uptime_seconds: number
  /** `ok` when the database answered `SELECT 1`; the object store is not probed. */
  database: 'ok' | 'error'
  /** False when `[r2]` is configured off — the object endpoints answer 501. */
  object_store: boolean
  /** Handler kinds this instance accepts; an enqueue for anything else is 400. */
  job_kinds: string[]
}

export interface RustObjectMeta {
  key: string
  content_type: string
  size: number
  sha256: string
  created_at: string
  /** Public URL when `[r2] public_base_url` is set, else the API download path. */
  url: string
}

export interface EnqueueJobInput {
  kind: string
  payload?: RustJson
  /** Idempotency key: two enqueues with the same reference yield one job. */
  reference?: string
  max_attempts?: number
  /** Hold the job for this long before it becomes claimable. */
  delay_seconds?: number
}

/** `GET /healthz` — unauthenticated on the core, still signed here. */
export function rustHealth(env: RustClientEnv, timeoutMs?: number): Promise<RustHealth> {
  return callRustCore<RustHealth>(env, { path: '/healthz', timeoutMs })
}

/**
 * `GET /version` — just the build version, for a cheap liveness/identity check
 * that does not touch the database (`/healthz` probes it).
 */
export function rustVersion(env: RustClientEnv, timeoutMs?: number): Promise<{ version: string }> {
  return callRustCore<{ version: string }>(env, { path: '/version', timeoutMs })
}

/** `POST /api/v1/jobs` */
export function enqueueJob(
  env: RustClientEnv,
  input: EnqueueJobInput,
): Promise<{ job: RustJob; duplicate: boolean }> {
  return callRustCore(env, { method: 'POST', path: '/api/v1/jobs', body: input })
}

/**
 * `GET /api/v1/jobs/{id}` — includes the attempt log.
 *
 * The Rust side is `#[serde(flatten)]`-ed (`JobView`), so `attempt_log` sits
 * **beside** the job fields — there is no `{ job: … }` wrapper. Typing it as one
 * would make every `job.id` read `undefined` while the request still succeeds.
 */
export function getJob(
  env: RustClientEnv,
  id: string,
): Promise<RustJobWithAttempts> {
  return callRustCore(env, { path: `/api/v1/jobs/${encodeURIComponent(id)}` })
}

/** `GET /api/v1/jobs?status=&limit=` — newest first, bodies excluded. */
export function listJobs(
  env: RustClientEnv,
  options: { status?: RustJobStatus; limit?: number } = {},
): Promise<{ jobs: RustJob[] }> {
  return callRustCore(env, {
    path: '/api/v1/jobs',
    query: { status: options.status, limit: options.limit },
  })
}

/** `GET /api/v1/jobs/stats` — one row per status, zeros included. */
export function jobStats(env: RustClientEnv): Promise<RustQueueStats> {
  return callRustCore(env, { path: '/api/v1/jobs/stats' })
}

/** `POST /api/v1/jobs/{id}/requeue` — failed job back to pending, budget reset. */
export function requeueJob(
  env: RustClientEnv,
  id: string,
): Promise<RustJobWithAttempts> {
  return callRustCore(env, {
    method: 'POST',
    path: `/api/v1/jobs/${encodeURIComponent(id)}/requeue`,
  })
}

/**
 * `PUT /api/v1/objects/{key}` — the core writes the bytes to R2 and records the
 * metadata row. Keys are caller-chosen and may contain `/` (`avatars/u1.png`).
 */
export function putObject(
  env: RustClientEnv,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<RustObjectMeta> {
  const request: RustRequest = {
    method: 'PUT',
    path: `/api/v1/objects/${encodePath(key)}`,
    rawBody: bytes,
    contentType,
  }
  return callRustCore(env, request)
}

/** `GET /api/v1/objects?prefix=&limit=` — metadata only, no bytes. */
export function listObjects(
  env: RustClientEnv,
  options: { prefix?: string; limit?: number } = {},
): Promise<{ objects: RustObjectMeta[] }> {
  return callRustCore(env, {
    path: '/api/v1/objects',
    query: { prefix: options.prefix, limit: options.limit },
  })
}

/** `GET /api/v1/objects/{key}` — the raw response, for streaming to the client. */
export function getObject(
  env: RustClientEnv,
  key: string,
): Promise<Response> {
  return callRustCoreRaw(env, { path: `/api/v1/objects/${encodePath(key)}` })
}

/** `DELETE /api/v1/objects/{key}` — removes the R2 object and its metadata row. */
export function deleteObject(env: RustClientEnv, key: string): Promise<void> {
  return callRustCore(env, { method: 'DELETE', path: `/api/v1/objects/${encodePath(key)}` })
}

/**
 * Percent-encode each path segment, keeping the slashes: an object key is a
 * path, and the core's wildcard route expects the separators intact.
 */
function encodePath(key: string): string {
  return key
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join('/')
}
