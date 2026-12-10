/**
 * The gate in front of better-auth's built-in `/api/auth/admin/*` endpoints.
 *
 * Our admin surfaces all call `assertAdmin()`, but better-auth ships its own
 * admin plugin (list users, ban, set role, impersonate…) mounted under
 * `/api/auth/admin/*` and checks only the *session's* `role` — which is exactly
 * the value the cookie cache keeps for five minutes. That leaves a window where
 * an operator who just removed an email from `ADMIN_EMAILS` is refused by every
 * page of ours and still accepted by better-auth's own endpoints.
 *
 * So the raw auth route runs this guard first. For an admin API path it applies
 * the same gate as everything else — a fresh DB session read plus the
 * `ADMIN_EMAILS` sync, which performs the demotion invalidation (see
 * `assert-admin.core.ts`). Non-admin paths (`/api/auth/sign-in/email`, …) are
 * untouched.
 *
 * `stop-impersonating` is exempt on purpose: an impersonated session is *not* an
 * admin session (it carries the target user's role), and trapping someone inside
 * the impersonation would be worse than the risk of the endpoint itself.
 *
 * The gate is a parameter rather than an import so this module stays free of
 * `@tanstack/react-start/server` — the route passes `assertAdmin`, and a workers
 * test passes the same logic wired to a test auth instance.
 */
import { isNotFound } from '@tanstack/react-router'
import { createLogger } from '@/lib/logger'

const log = createLogger('admin:api')

/** better-auth mounts the admin plugin at `${basePath}/admin/…`. */
const ADMIN_API_BASE = '/api/auth/admin'
/** The one admin endpoint a non-admin session legitimately calls. */
const STOP_IMPERSONATING = `${ADMIN_API_BASE}/stop-impersonating`

/** Resolves for an admin, throws for everyone else. */
export type AdminGate = () => Promise<unknown>

function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
}

/** True for `/api/auth/admin` and everything below it. */
export function isAdminApiPath(pathname: string): boolean {
  const clean = normalizePath(pathname)
  return clean === ADMIN_API_BASE || clean.startsWith(`${ADMIN_API_BASE}/`)
}

/** True for the impersonation exit an impersonated session has to be able to call. */
export function isAdminApiExitPath(pathname: string): boolean {
  return normalizePath(pathname) === STOP_IMPERSONATING
}

/**
 * Return a 404 `Response` when the request must be refused, or `null` to let it
 * through.
 *
 * A refused request is a plain 404 — same reasoning as `assertAdmin`: a
 * non-admin must not learn that the endpoint exists.
 */
export async function guardAdminApi(request: Request, gate: AdminGate): Promise<Response | null> {
  const pathname = normalizePath(new URL(request.url).pathname)
  if (!isAdminApiPath(pathname)) return null
  if (isAdminApiExitPath(pathname)) return null

  try {
    await gate()
    return null
  } catch (error) {
    // Anything other than the expected not-found is a real failure (a D1 blip
    // during the session read). Keep the gate closed — refusing an admin is a
    // far smaller problem than letting a demoted one through — but say so.
    if (!isNotFound(error)) log.error('gate failed; refusing the request', { error, pathname })
    return notFoundResponse(error)
  }
}

/**
 * Build the refusal response, forwarding any `Set-Cookie` the gate attached.
 *
 * This `Response` replaces the framework one, so cookies written through the
 * request context are lost — the demotion refresh (`assertAdminWith`) therefore
 * puts them on the thrown `notFound({ headers })`, and they are copied here. A
 * refusal that keeps handing back the stale `role=admin` cookie would leave the
 * cache window open from the browser's point of view.
 */
function notFoundResponse(error: unknown): Response {
  const headers = new Headers()
  if (isNotFound(error) && error.headers) {
    const source = new Headers(error.headers)
    // `set-cookie` must not go through the `Headers` iterator: it joins repeated
    // values with a comma, and a cookie value may contain one. Copy the cookies
    // one by one first, then the remaining headers.
    for (const cookie of source.getSetCookie?.() ?? []) headers.append('set-cookie', cookie)
    source.delete('set-cookie')
    for (const [name, value] of source) headers.set(name, value)
  }
  return new Response('Not Found', { status: 404, headers })
}
