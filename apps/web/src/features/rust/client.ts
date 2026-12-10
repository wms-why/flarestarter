/**
 * The signed HTTP client for the Rust core — the only way in.
 *
 * Every call goes through {@link callRustCore}, which enforces the contract in
 * `signature.ts` in one place: resolve the transport (VPC binding, else plain
 * fetch), read the shared secret, sign `method + path + query + timestamp +
 * request id + body hash`, send, then normalise failures into
 * {@link RustCoreError}.
 *
 * Nothing here retries. A retry is only safe when the endpoint is idempotent,
 * and that is a property of the *request*, not of the transport: enqueues carry
 * an optional `reference` (Turso's unique index makes a repeat return the first
 * job) and reads are naturally safe, but a retry loop inside the client would
 * hide that distinction from the caller. Re-sign and retry explicitly where it
 * is safe — `requestId` is fresh per attempt, so a retry is never mistaken for
 * a replay by the core.
 */
import { RustCoreError, asRustErrorCode, type RustErrorEnvelope } from './errors'
import { canonicalQuery, signRequest } from './signature'
import { resolveRustTransport, type RustTransport, type RustTransportEnv } from './transport'

/** Default per-request budget. The core is on the same cloud fabric; 10s is generous. */
export const DEFAULT_TIMEOUT_MS = 10_000

/** Env this client reads. Everything is optional so the switch can be off. */
export interface RustClientEnv extends RustTransportEnv {
  RUST_CORE_ENABLED?: string
  RUST_CORE_HMAC_SECRET?: string
  RUST_CORE_TIMEOUT_MS?: string
}

/** One request to the core. */
export interface RustRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Path under the base URL, e.g. `/api/v1/jobs`. Must start with `/`. */
  path: string
  /**
   * Query parameters. An object is canonicalised (sorted, RFC 3986) — pass a
   * string only when it is already canonical.
   */
  query?: Record<string, string | number | boolean | null | undefined> | string
  /** JSON body, serialised here. Mutually exclusive with {@link rawBody}. */
  body?: unknown
  /** Raw bytes (object uploads). Mutually exclusive with {@link body}. */
  rawBody?: Uint8Array
  /** Overrides the default JSON content type (used with `rawBody`). */
  contentType?: string
  /** Per-call timeout override. */
  timeoutMs?: number
}

/**
 * Send a signed request and parse the JSON response.
 *
 * `T` is the caller's promise about the payload — the core's responses are not
 * schema-validated here on purpose: a starter should not pay a validator on
 * every hop, and the typed wrappers in `api.ts` are the contract. Unknown fields
 * are ignored by those wrappers, which is what lets the core add one without a
 * Worker deploy.
 */
export async function callRustCore<T>(env: RustClientEnv, request: RustRequest): Promise<T> {
  const response = await callRustCoreRaw(env, request)
  if (response.status === 204) return undefined as T
  const text = await response.text()
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new RustCoreError(
      'rust_core_bad_response',
      `The Rust core returned a non-JSON body for ${request.method ?? 'GET'} ${request.path}.`,
      response.status,
    )
  }
}

/**
 * The same request, unparsed — for callers that stream or need the headers
 * (object downloads, `x-request-id` on a job enqueue).
 */
export async function callRustCoreRaw(
  env: RustClientEnv,
  request: RustRequest,
): Promise<Response> {
  const transport = resolveRustTransport(env)
  const secret = requireSecret(env)
  const method = request.method ?? 'GET'
  const path = request.path.startsWith('/') ? request.path : `/${request.path}`
  const query = typeof request.query === 'string' ? request.query : canonicalQueryOf(request.query)
  const body = encodeBody(request)
  const timeoutMs = request.timeoutMs ?? timeoutOf(env)

  const headers = await signRequest(secret, {
    method,
    path,
    query,
    body: body.bytes,
  })

  const init: RequestInit = {
    method,
    headers: {
      // Access service-token headers first: they are consumed at the edge and
      // are deliberately outside the signature (see `transport.ts`).
      ...transport.accessHeaders,
      ...headers,
      ...(body.contentType ? { 'content-type': body.contentType } : {}),
    },
    body: body.bytes.byteLength > 0 ? body.bytes : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  }

  const url = `${transport.baseUrl}${path}${query ? `?${query}` : ''}`

  let response: Response
  try {
    response = await transport.fetcher.fetch(url, init)
  } catch (error) {
    throw mapTransportFailure(error, transport, timeoutMs)
  }

  if (!response.ok) throw await responseError(response, method, path)
  return response
}

/** Read the shared secret, refusing anything too short to be one. */
function requireSecret(env: RustClientEnv): string {
  const secret = env.RUST_CORE_HMAC_SECRET?.trim() ?? ''
  if (!secret) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_HMAC_SECRET is empty: it must match one of the core\'s http.hmac_secrets.',
    )
  }
  // The core enforces the same floor at startup. A short secret is a
  // configuration bug worth failing loudly on, not a value to HMAC with.
  if (secret.length < 32) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_HMAC_SECRET is shorter than 32 characters; generate one with ' +
        '`flarestarter-core gen-secret` or `openssl rand -hex 32`.',
    )
  }
  return secret
}

function timeoutOf(env: RustClientEnv): number {
  const raw = env.RUST_CORE_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_TIMEOUT_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 100 ? Math.floor(parsed) : DEFAULT_TIMEOUT_MS
}

interface EncodedBody {
  /** Narrowed on purpose: `BodyInit` rejects `Uint8Array<ArrayBufferLike>`. */
  bytes: Uint8Array<ArrayBuffer>
  contentType?: string
}

function encodeBody(request: RustRequest): EncodedBody {
  if (request.rawBody) {
    // Copied so the bytes we sign are the bytes we send.
    return { bytes: new Uint8Array(request.rawBody), contentType: request.contentType }
  }
  if (request.body === undefined) return { bytes: new Uint8Array(0) }
  return {
    bytes: new TextEncoder().encode(JSON.stringify(request.body)),
    contentType: request.contentType ?? 'application/json',
  }
}

/**
 * The query string that gets signed — the same canonicalisation the signer
 * documents, so there is one definition of ordering in the codebase.
 */
function canonicalQueryOf(query: RustRequest['query']): string {
  if (query === undefined) return ''
  if (typeof query === 'string') return query.replace(/^\?/, '')
  return canonicalQuery(query)
}

function mapTransportFailure(
  error: unknown,
  transport: RustTransport,
  timeoutMs: number,
): RustCoreError {
  const name = (error as { name?: string } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new RustCoreError(
      'rust_core_timeout',
      `The Rust core did not answer within ${timeoutMs}ms (${transport.kind} → ${transport.baseUrl}).`,
    )
  }
  const detail = error instanceof Error ? error.message : String(error)
  return new RustCoreError(
    'rust_core_unreachable',
    `Cannot reach the Rust core (${transport.kind} → ${transport.baseUrl}): ${detail}`,
  )
}

async function responseError(
  response: Response,
  method: string,
  path: string,
): Promise<RustCoreError> {
  const text = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = text ? (JSON.parse(text) as unknown) : undefined
  } catch {
    // Non-JSON failure (a tunnel 502 page, for instance) — fall through to the
    // status-only classifications below.
  }

  if (isErrorEnvelope(parsed)) {
    return new RustCoreError(
      asRustErrorCode(parsed.error.code),
      parsed.error.message || `${method} ${path} failed with ${response.status}.`,
      response.status,
    )
  }

  // Axum's `TimeoutLayer` answers 408 with an **empty** body: there is no
  // envelope to parse, and calling it a protocol error would hide the one thing
  // worth retrying.
  if (response.status === 408) {
    return new RustCoreError(
      'rust_core_timeout',
      `${method} ${path} hit the core's own request timeout (HTTP 408).`,
      response.status,
    )
  }

  // `/healthz` answers 503 with a *health* body (not an error envelope) when its
  // database probe fails. That is a storage outage the operator can act on, not
  // a broken contract — 503 with an empty body (a proxy in front) is the same
  // conclusion by a different route.
  if (response.status === 503) {
    const health = isHealthBody(parsed) ? parsed : undefined
    return new RustCoreError(
      'storage_unavailable',
      health
        ? `The Rust core is degraded: its database probe failed (${method} ${path}).`
        : `The Rust core answered 503 with no health body (${method} ${path}).`,
      response.status,
    )
  }

  return new RustCoreError(
    'rust_core_bad_response',
    `${method} ${path} failed with HTTP ${response.status} and no error envelope.`,
    response.status,
  )
}

function isErrorEnvelope(value: unknown): value is RustErrorEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const error = (value as { error?: unknown }).error
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
}

/** Shape of `/healthz`'s 503 body (see `HealthBody` in the Rust crate). */
function isHealthBody(value: unknown): value is { status: string; database: string } {
  if (typeof value !== 'object' || value === null) return false
  const body = value as { status?: unknown; database?: unknown }
  return typeof body.status === 'string' && typeof body.database === 'string'
}
