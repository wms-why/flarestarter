/**
 * Errors from the Worker → Rust core hop.
 *
 * One class with a string `code`, because every branch point in the UI or a
 * server fn is "which of these happened", not "what is the message". The codes
 * mirror the Rust side's `AppError::code()` one for one — `not_implemented`
 * included (a route that exists but has no backend, e.g. object endpoints with
 * no `[r2]` section, answers 501) — plus the four the Worker itself can produce
 * before a request leaves the isolate. A caller can therefore switch on `code`
 * without knowing which side refused.
 *
 * The union is deliberately *closed*: it is the set Rust actually emits, so a
 * `case` for a code that never arrives cannot hide a typo. Codes Rust never
 * produces (`forbidden`, `rate_limited`) are absent for that reason — an unknown
 * string from the wire falls back to `internal_error` in {@link asRustErrorCode}.
 *
 * Dual-side gate: `apps/core/flarestarter-core/tests/wire_contract.rs` pins the
 * Rust code list and `contract.node.test.ts` pins this one against the same
 * fixture, so adding an `AppError` variant breaks both sides instead of one.
 */
export type RustCoreErrorCode =
  /** `RUST_CORE_ENABLED` is off. */
  | 'rust_core_disabled'
  /** Switch is on but no base URL / no secret is configured. */
  | 'rust_core_not_configured'
  /** The tunnel or the process behind it is down. */
  | 'rust_core_unreachable'
  /** No response within `RUST_CORE_TIMEOUT_MS`, or the core's own 30s timeout (408). */
  | 'rust_core_timeout'
  /** The core answered with something that is not the documented envelope. */
  | 'rust_core_bad_response'
  /** Signature rejected: wrong secret, clock skew, or a replayed request id. */
  | 'unauthorized'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  /** Route exists, backend is not configured (e.g. objects without `[r2]`) — HTTP 501. */
  | 'not_implemented'
  /** Turso/R2 is unreachable — HTTP 500, or a healthz 503 with `database: 'error'`. */
  | 'storage_unavailable'
  | 'internal_error'

export class RustCoreError extends Error {
  readonly code: RustCoreErrorCode
  /** HTTP status when the failure came from a response, else undefined. */
  readonly status?: number

  constructor(code: RustCoreErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'RustCoreError'
    this.code = code
    this.status = status
  }
}

/** The error envelope the Rust API returns for every non-2xx. */
export interface RustErrorEnvelope {
  error: { code: string; message: string }
}

/**
 * Every code the core can put on the wire, mirroring `AppError::code()`.
 * `forbidden` / `rate_limited` are intentionally absent: the core has no such
 * variants, so treating them as known would only make a typo look handled.
 */
export const RUST_CORE_WIRE_CODES: readonly string[] = [
  'unauthorized',
  'invalid_request',
  'not_found',
  'conflict',
  'payload_too_large',
  'not_implemented',
  'storage_unavailable',
  'internal_error',
]

/** Set form of the list above, for the wire-narrowing lookup. */
const KNOWN_CODES = new Set<string>(RUST_CORE_WIRE_CODES)

/** Narrow a string from the wire to a code we promise to branch on. */
export function asRustErrorCode(raw: unknown): RustCoreErrorCode {
  return typeof raw === 'string' && KNOWN_CODES.has(raw)
    ? (raw as RustCoreErrorCode)
    : 'internal_error'
}
