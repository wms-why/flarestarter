/**
 * A minimal structured logger: one JSON object per line.
 *
 * Cloudflare Workers Logs indexes fields, not prose — `console.log('[billing]',
 * x, y)` arrives as a string you can only grep, while one JSON line gives you
 * `level`, `scope`, `msg` and each value as a separate column you can filter on
 * and alert by. This module is the smallest thing that produces those lines.
 *
 * Three deliberate properties:
 *
 *  1. **Pure.** No `src/features/**`, no `@/lib/env` — so it is node-testable and
 *     importable from a browser bundle (`src/architecture.node.test.ts` holds the
 *     line for the first half).
 *  2. **Redacting by construction.** Logs are where secrets leak: a provider
 *     response object, a `Headers` dump, an auth payload. Every key whose
 *     normalised name contains a sensitive word is replaced with `[redacted]`
 *     *before* serialisation, recursively, so a caller cannot forget. Call sites
 *     still must not put a secret in the message string — this is the net, not
 *     the licence.
 *  3. **Never throws.** Logging must not be able to fail a request: circular
 *     references, `Error` instances, BigInt and getters all serialise or degrade,
 *     and the write is wrapped.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogMeta = Record<string, unknown>

/** The marker written in place of a sensitive value. */
export const REDACTED = '[redacted]'

/**
 * Field names whose value is never logged. Matched against the key lowercased
 * with punctuation removed, so `api_key`, `apiKey`, `X-Api-Key`, `private_key`
 * and `PrivateKey` all hit.
 */
const SENSITIVE_KEY_PARTS = [
  'secret',
  'token',
  'password',
  'authorization',
  'cookie',
  'apikey',
  'privatekey',
  'signature',
] as const

/** Deep enough for a provider event, shallow enough to stay cheap. */
const MAX_DEPTH = 6

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** True when a field name looks like it carries a credential. */
export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key)
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part))
}

/**
 * Turn any value into something `JSON.stringify` accepts, redacting by key.
 *
 * Errors are the one special case worth the code: `JSON.stringify(new Error())`
 * is `{}`, which is how a log line ends up saying nothing at all. They become
 * `{ name, message, stack }` with the stack trimmed to its first frames.
 */
function serialize(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value

  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') return value
  if (type === 'bigint') return value.toString()
  if (type === 'function' || type === 'symbol') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack.split('\n').slice(0, 3).join('\n') } : {}),
    }
  }

  if (type !== 'object') return String(value)
  if (depth >= MAX_DEPTH) return '[max-depth]'

  const object = value as object
  if (seen.has(object)) return '[circular]'
  seen.add(object)

  if (Array.isArray(value)) return value.map((item) => serialize(item, seen, depth + 1))

  if (value instanceof Map) {
    return serialize(Object.fromEntries(value), seen, depth + 1)
  }
  if (value instanceof Set) {
    return serialize([...value], seen, depth + 1)
  }
  if (value instanceof Headers) {
    // Header names are the interesting part; values may be credentials, so the
    // sensitive ones are redacted by the same key rule as any other object.
    return serialize(Object.fromEntries(value.entries()), seen, depth + 1)
  }

  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? REDACTED : serialize(item, seen, depth + 1)
  }
  return out
}

/** Recursively redact a metadata object (exported for tests and callers). */
export function redactMeta(meta: LogMeta): LogMeta {
  return serialize(meta, new WeakSet(), 0) as LogMeta
}

/**
 * Build the JSON line for one event.
 *
 * Fixed fields first (`level`, `scope`, `msg`, `ts`), then the caller's metadata.
 * Metadata cannot overwrite them — a `{ level: 'debug' }` in a payload must not
 * turn an error into a debug line.
 */
export function formatLogLine(
  level: LogLevel,
  scope: string,
  msg: string,
  meta?: LogMeta,
): string {
  const line: Record<string, unknown> = {
    level,
    scope,
    msg,
    ts: new Date().toISOString(),
  }
  if (meta) {
    const redacted = redactMeta(meta)
    for (const [key, value] of Object.entries(redacted)) {
      if (key in line) continue
      line[key] = value
    }
  }
  return JSON.stringify(line)
}

export interface Logger {
  debug(msg: string, meta?: LogMeta): void
  info(msg: string, meta?: LogMeta): void
  warn(msg: string, meta?: LogMeta): void
  error(msg: string, meta?: LogMeta): void
  /** A namespaced child: `logger.child('webhook')` → scope `app:webhook`. */
  child(scope: string): Logger
}

/**
 * A logger bound to a scope string.
 *
 * `scope` should name the module (`'billing:webhook'`, `'cron'`, `'admin:api'`),
 * because the first question about a log line is always "where from". The colon
 * is deliberate: a dotted scope like `billing.webhook` reads like an i18n key,
 * and the i18n route gate counts string literals of that shape as copy usage.
 */
export function createLogger(scope: string): Logger {
  const write = (level: LogLevel, msg: string, meta?: LogMeta) => {
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    try {
      sink(formatLogLine(level, scope, msg, meta))
    } catch {
      // A logger that throws turns a handled error into a 500. Swallow.
    }
  }
  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    child: (childScope) => createLogger(`${scope}:${childScope}`),
  }
}

/** The app-wide logger. Prefer a `createLogger('…')` scoped to the module. */
export const logger = createLogger('app')
