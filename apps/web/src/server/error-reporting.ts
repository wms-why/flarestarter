/**
 * Where a caught error goes: one structured log line **and** Sentry.
 *
 * Both, always. A log line is what someone reading Workers Logs during an
 * incident will find; Sentry is what pages, groups repeats and keeps the stack.
 * Keeping the pair in one function is what stops the common half-measure — a
 * `console.error` that never reaches Sentry, or a `captureException` with no
 * searchable context in the logs.
 *
 * **Degrades to nothing.** Without `SENTRY_DSN` the Worker is not wrapped by
 * `Sentry.withSentry`, no client exists, and `captureException` is skipped — the
 * logger line still happens. That is the repo rule for optional integrations:
 * missing keys mean "off", not "broken".
 *
 * Server-only (imports `@/lib/env` and `@sentry/cloudflare`): import it from
 * `.server.ts` modules, the Worker entry and server routes — never from a client
 * component. `__root.tsx`'s loader catch deliberately uses the pure `logger`
 * instead, because that file is bundled for the browser too.
 */
import * as Sentry from '@sentry/cloudflare'
import { logger, type LogMeta } from '@/lib/logger'

/** Whether a Sentry client is active for this invocation (i.e. a DSN was set). */
function hasSentryClient(): boolean {
  try {
    return Sentry.getClient() !== undefined
  } catch {
    // `getClient()` touches AsyncLocalStorage; outside a wrapped request (cron,
    // tests) it can throw. No client then.
    return false
  }
}

/**
 * Report a caught error. Never throws, so it is safe as the last statement of a
 * `catch` block that is about to degrade gracefully.
 *
 * @param scope module identifier, e.g. `'billing.webhook'` — the first thing
 *   anyone reading the logs wants to know.
 */
export function reportError(scope: string, error: unknown, meta?: LogMeta): void {
  const log = logger.child(scope)
  log.error('caught error', { error, ...meta })

  if (!hasSentryClient()) return
  try {
    Sentry.captureException(error, meta ? { extra: meta } : undefined)
  } catch {
    // Reporting must not be able to fail the request it is reporting on.
  }
}
