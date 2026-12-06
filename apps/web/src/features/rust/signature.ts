/**
 * The HMAC wire contract between this Worker and the Rust core.
 *
 * `apps/core/flarestarter-core` is a long-lived process reached over a Cloudflare
 * Tunnel (Workers VPC binding, see `transport.ts`). The tunnel already gives us
 * TLS and keeps the origin off the public internet, but it does not tell the
 * Rust side *who* called it: a VPC binding is reachable by any Worker in the
 * account that is granted it, and the tunnel token only proves the tunnel, not
 * the caller. So every request carries a shared-secret HMAC signature.
 *
 * Canonical string (LF-joined, no trailing newline) — the Rust verifier in
 * `apps/core/flarestarter-core/src/auth/signature.rs` builds the exact same bytes:
 *
 * ```text
 * v1
 * <METHOD>              uppercase
 * <PATH>                pathname as sent, percent-encoded, no query
 * <QUERY>               raw query string as sent, no leading '?', "" when absent
 * <TIMESTAMP>           unix seconds, decimal
 * <REQUEST-ID>          32 lowercase hex chars (16 random bytes)
 * <BODY-SHA256>         lowercase hex sha256 of the raw body, "" body included
 * ```
 *
 * Headers:
 *
 * | Header        | Value                       |
 * | ------------- | --------------------------- |
 * | `X-Timestamp` | unix seconds                |
 * | `X-Request-Id`| 32 hex chars                |
 * | `X-Signature` | `v1=<lowercase hex HMAC>`   |
 *
 * Why three headers when the obvious design is two: a timestamp alone only
 * bounds *when* a captured request can be replayed (the verifier accepts a
 * ±5 min window), it cannot stop a replay *inside* that window. `X-Request-Id`
 * is the dedupe key — the Rust side remembers every id it accepted for twice
 * the skew window and rejects a repeat. It is signed, so it cannot be swapped
 * for a fresh one without the secret.
 *
 * The query is signed **as sent** — no re-encoding on either side — so the
 * caller must emit it in canonical order (sorted by key, then value, RFC 3986
 * percent-encoding). {@link canonicalQuery} does that; passing a pre-built
 * string means promising it already is.
 *
 * Pure module: WebCrypto only, no `cloudflare:workers`, so it is node-testable
 * and importable by client code if it ever needs to sign (it should not).
 */

/** Bumped only with a breaking change to the canonical string. */
export const SIGNATURE_VERSION = 'v1'

export const SIGNATURE_HEADER = 'x-signature'
export const TIMESTAMP_HEADER = 'x-timestamp'
export const REQUEST_ID_HEADER = 'x-request-id'

/**
 * How far the core's clock may differ from ours, in seconds. The Rust side
 * reads the same window from `[http] max_clock_skew_seconds`; 300 is the
 * default on both ends and the value the docs quote.
 */
export const MAX_CLOCK_SKEW_SECONDS = 300

/** A fully-resolved signing input, before the body is hashed. */
export interface SignatureInput {
  method: string
  /** Pathname only: `/api/v1/jobs/abc`. Never includes `?`. */
  path: string
  /** Raw query string, already canonical. `''`/`undefined` when there is none. */
  query?: string
  /** Unix seconds. */
  timestamp: number
  requestId: string
  /** Lowercase hex sha256 of the raw body bytes. */
  bodySha256: string
}

/** Everything needed to sign one request. */
export interface SignRequestInput {
  method: string
  path: string
  query?: string
  /** Body exactly as it will be sent, or `undefined`/`null` for none. */
  body?: string | Uint8Array | ArrayBuffer
  /** Injectable for tests; defaults to the current clock. */
  timestamp?: number
  /** Injectable for tests; defaults to {@link randomRequestId}. */
  requestId?: string
}

/** The headers a signed request must carry. */
export interface SignatureHeaders {
  'x-signature': string
  'x-timestamp': string
  'x-request-id': string
}

/**
 * Build the exact string that gets signed.
 *
 * Takes the body hash rather than the body so it stays synchronous — the async
 * part (SHA-256) lives in {@link signRequest}, and this function is the piece
 * worth asserting on byte for byte.
 */
export function canonicalRequestString(input: SignatureInput): string {
  const path = input.path.startsWith('/') ? input.path : `/${input.path}`
  return [
    SIGNATURE_VERSION,
    input.method.toUpperCase(),
    path,
    input.query ?? '',
    String(input.timestamp),
    input.requestId,
    input.bodySha256,
  ].join('\n')
}

/**
 * Canonicalise a query object: drop undefined/null, sort by key, RFC 3986
 * encode both halves.
 */
export function canonicalQuery(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null)
    .sort()
    .map((key) => `${rfc3986(key)}=${rfc3986(String(params[key]))}`)
    .join('&')
}

/** Percent-encoding that matches what the Rust side re-encodes: RFC 3986. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** 16 random bytes as 32 lowercase hex chars — the replay dedupe key. */
export function randomRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return toHex(bytes)
}

/** Lowercase hex SHA-256 of the raw body bytes (`''` hashes the empty input). */
export async function sha256Hex(body?: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = toBytes(body)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return toHex(new Uint8Array(digest))
}

/**
 * Sign a request: returns the three headers to send.
 *
 * The secret is used as raw UTF-8 bytes — generate it with `openssl rand -hex
 * 32` (or `flarestarter-core gen-secret`) and store it as the `RUST_CORE_HMAC_SECRET`
 * Worker secret and the core's `http.hmac_secrets` entry.
 */
export async function signRequest(
  secret: string,
  input: SignRequestInput,
): Promise<SignatureHeaders> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000)
  const requestId = input.requestId ?? randomRequestId()
  const bodySha256 = await sha256Hex(input.body)
  const canonical = canonicalRequestString({
    method: input.method,
    path: input.path,
    query: input.query,
    timestamp,
    requestId,
    bodySha256,
  })
  const signature = await hmacSha256Hex(secret, canonical)
  return {
    'x-signature': `${SIGNATURE_VERSION}=${signature}`,
    'x-timestamp': String(timestamp),
    'x-request-id': requestId,
  }
}

/** Hex HMAC-SHA256 over the UTF-8 bytes of `message`. */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return toHex(new Uint8Array(signature))
}

/**
 * Normalise the accepted body shapes to one concrete buffer.
 *
 * The copy is deliberate: it narrows `Uint8Array<ArrayBufferLike>` (what a caller
 * hands us) to `Uint8Array<ArrayBuffer>` (what WebCrypto's `BufferSource` and
 * `BodyInit` accept), and it keeps `signRequest` from hashing a view that the
 * caller mutates between the hash and the send.
 */
function toBytes(body?: string | Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (body === undefined || body === null) return new Uint8Array(0)
  if (typeof body === 'string') return new TextEncoder().encode(body)
  return new Uint8Array(body as ArrayBuffer | ArrayLike<number>)
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}
