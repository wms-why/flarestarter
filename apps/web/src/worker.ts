/**
 * Cloudflare Worker entry (wrangler `main`). Wraps the framework's default
 * server entry so every deployed response goes through cross-cutting steps:
 *   1. validate required env once per isolate (fail fast on misconfig),
 *   2. add baseline security headers, and
 *   3. report unhandled exceptions to Sentry (when SENTRY_DSN is set).
 *
 * Importing `@tanstack/react-start/server-entry` reuses the exact handler the
 * framework would otherwise run, so SSR/streaming behaviour is unchanged.
 */
import * as Sentry from '@sentry/cloudflare'
import entry from '@tanstack/react-start/server-entry'
import { withSecurityHeaders } from '@/lib/security-headers'
import { assertEnvOnce } from '@/lib/env-validate'
import { createLogger } from '@/lib/logger'
import { configuredProviders } from '@/features/billing/plans'
import { createDb } from '@/db/client'
import { runCleanup } from '@/features/maintenance/cleanup'
import { runCreditJobs } from '@/features/credits/credits.server'
import { reportError } from '@/server/error-reporting'
import { htmlToMarkdown } from '@/lib/html-to-markdown'
import {
  appendVaryAccept,
  markdownResponseHeaders,
  prefersMarkdown,
} from '@/lib/markdown-negotiation'

const log = createLogger('cron')

const fetchHandler = (
  entry as { fetch: (request: Request, env: Cloudflare.Env, ctx: ExecutionContext) => Promise<Response> }
).fetch

const isHtmlResponse = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')

/** Fetch the HTML page and return its Markdown variant when it is HTML. */
async function fetchHtmlAndNegotiate(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const htmlResponse = await fetchHandler(requestHtml(request), env, ctx)
  if (!isHtmlResponse(htmlResponse)) return htmlResponse

  const markdown = htmlToMarkdown(await htmlResponse.text())
  return new Response(request.method === 'HEAD' ? null : markdown, {
    status: htmlResponse.status,
    statusText: htmlResponse.statusText,
    headers: markdownResponseHeaders(htmlResponse.headers, markdown),
  })
}

/** Normal HTML path; advertises `Vary: Accept` so caches keep both variants. */
async function fetchHtmlAndMark(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
  negotiable: boolean,
): Promise<Response> {
  const response = await fetchHandler(request, env, ctx)
  if (!negotiable || !isHtmlResponse(response)) return response
  const headers = new Headers(response.headers)
  appendVaryAccept(headers)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Validate env once per isolate, before any handler touches a binding.
 *
 * The vendor list is supplied here (not imported inside `env-validate`) so that
 * module stays a pure `lib` module with no dependency on `src/features/**`.
 */
const assertEnv = () =>
  assertEnvOnce({ configuredProviders: configuredProviders() })

const isNegotiablePage = (request: Request): boolean => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  const pathname = new URL(request.url).pathname
  if (pathname === '/api' || pathname.startsWith('/api/')) return false
  if (pathname.startsWith('/cdn-cgi/')) return false
  // Static assets and extension routes (llms.txt, robots.txt, sitemap.xml, …)
  // are not HTML pages and should pass through unchanged.
  const lastSegment = pathname.split('/').pop() ?? ''
  return !lastSegment.includes('.')
}

/** Same request with an HTML Accept header, so the framework renders the page. */
const requestHtml = (request: Request): Request => {
  const headers = new Headers(request.headers)
  headers.set('accept', 'text/html')
  return new Request(request, { headers })
}

const handler = {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    await assertEnv()

    // Content negotiation: `Accept: text/markdown` gets a Markdown variant of
    // the HTML page. The framework SSR handler rejects non-HTML Accept headers
    // with 406, so render as HTML internally and convert the response.
    const negotiable = isNegotiablePage(request)
    const wantsMarkdown = negotiable && prefersMarkdown(request.headers.get('Accept'))
    const response = wantsMarkdown
      ? await fetchHtmlAndNegotiate(request, env, ctx)
      : await fetchHtmlAndMark(request, env, ctx, negotiable)
    return withSecurityHeaders(response)
  },

  // Cron Triggers entry (schedule in wrangler.jsonc → triggers.crons). Runs the
  // maintenance cleanup and the credits backfill; extend with your own periodic
  // tasks (digests, etc.).
  //
  // A cron is the one handler that can run on a cold isolate with **no** request
  // before it, so it validates env too: a misconfigured deploy must fail loudly
  // here instead of quietly skipping every nightly job.
  async scheduled(_controller: ScheduledController, env: Cloudflare.Env, _ctx: ExecutionContext): Promise<void> {
    await assertEnv()
    const db = createDb(env.DB)
    const now = Date.now()

    // Each job gets its own try/catch: one failing nightly task must not skip
    // the next one. Before this, a throw in `runCleanup` silently cancelled the
    // credits backfill too, and nothing was logged.
    try {
      const result = await runCleanup(db, now)
      log.info('cleanup done', { result })
    } catch (error) {
      reportError('cron.cleanup', error)
    }

    // Monthly credit grants are normally issued lazily when a user's account is
    // read, so this is only a safety net for accounts nobody opens. The
    // `monthly:<userId>:<period>` idempotency key makes it a no-op for anyone
    // the lazy path already served, so daily running cannot double-grant.
    try {
      const credits = await runCreditJobs(db, now)
      log.info('credits backfill done', { result: credits })
    } catch (error) {
      reportError('cron.credits', error)
    }
  },
}

// withSentry catches unhandled exceptions / promise rejections in the worker.
// Returning undefined when no DSN is set disables Sentry entirely (degrades
// gracefully). tracesSampleRate: 0 keeps it errors-only — cheap by default.
export default Sentry.withSentry(
  (env: Cloudflare.Env) =>
    env.SENTRY_DSN ? { dsn: env.SENTRY_DSN, tracesSampleRate: 0, sendDefaultPii: false } : undefined,
  handler,
)
