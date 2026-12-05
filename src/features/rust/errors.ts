/**
 * Errors from the Worker → Rust core hop.
 *
 * One class with a string `code`, because every branch point in the UI or a
 * server fn is "which of these happened", not "what is the message". The codes
 * mirror the Rust side's `AppError::code()` (`invalid_request`, `not_found`,
 * `unauthorized`, `storage_unavailable`, …) plus the four the Worker itself can
 * produce before a request leaves the isolate. A caller can therefore switch on
 * `code` without knowing which side refused.
 */
export type RustCoreErrorCode =
  /** `RUST_CORE_ENABLED` is off. */
  | 'rust_core_disabled'
  /** Switch is on but no base URL / no secret is configured. */
  | 'rust_core_not_configured'
  /** The tunnel or the process behind it is down. */
  | 'rust_core_unreachable'
  /** No response within `RUST_CORE_TIMEOUT_MS`. */
  | 'rust_core_timeout'
  /** The core answered with something that is not the documented envelope. */
  | 'rust_core_bad_response'
  /** Signature rejected: wrong secret, clock skew, or a replayed request id. */
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'payload_too_large'
  | 'rate_limited'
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

const KNOWN_CODES = new Set<string>([
  'unauthorized',
  'forbidden',
  'invalid_request',
  'not_found',
  'conflict',
  'payload_too_large',
  'rate_limited',
  'storage_unavailable',
  'internal_error',
])

/** Narrow a string from the wire to a code we promise to branch on. */
export function asRustErrorCode(raw: unknown): RustCoreErrorCode {
  return typeof raw === 'string' && KNOWN_CODES.has(raw)
    ? (raw as RustCoreErrorCode)
    : 'internal_error'
}
