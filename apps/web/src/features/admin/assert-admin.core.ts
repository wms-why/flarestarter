/**
 * The admin gate itself: "is this session an admin in ADMIN_EMAILS?" — plus the
 * two-way role sync and the demotion invalidation.
 *
 * Split from `assert-admin.server.ts` (which only wires up `env`, the request
 * cookie and a better-auth instance) so the logic is importable from a workers
 * test: the `.server` wrapper pulls `@tanstack/react-start/server`, which cannot
 * resolve in the workers pool. Nothing here reads the Worker env or a request
 * context — the caller passes the auth instance, the DB, the headers and the
 * `ADMIN_EMAILS` value.
 *
 * ## Why demotion needs a session refresh
 *
 * better-auth's cookie cache keeps a signed copy of the session (including
 * `role`) for five minutes. On demotion we force a DB-backed `getSession` *before*
 * throwing: that recomputes the session from the demoted row and hands back a
 * refreshed cookie, so the next request — in this tab, in other tabs, and to
 * better-auth's own `/api/auth/admin/*` endpoints — no longer carries
 * `role=admin`. Skipping it leaves a five-minute window in which a removed admin
 * can still ban or impersonate.
 *
 * ## Why the refreshed cookies travel on the thrown 404
 *
 * That `Set-Cookie` has to reach the browser, and the two callers take different
 * paths. Inside a server fn, better-auth's `tanstackStartCookies` plugin writes
 * the cookies onto the framework response, so they arrive on their own. Inside
 * the raw `/api/auth/$` route, `guardAdminApi` builds its own `404 Response` and
 * the framework response is thrown away — so the gate attaches the refreshed
 * cookies to the thrown `notFound({ headers })` and the guard copies them onto
 * the 404. Without that, a demoted admin gets a 404 *and keeps the stale
 * `role=admin` cookie*, which is exactly the cache window this fix exists to
 * close.
 */
import { notFound } from '@tanstack/react-router'
import type { DB } from '@/db/client'
import type { createAuth } from '@/features/auth/auth.server'
import type { SessionUser } from '@/features/auth/readUser.server'
import { isAdminEmail } from './is-admin'
import { syncAdminRole } from './ensure-admin'

/** The better-auth instance shape, without importing the module at runtime. */
export type Auth = ReturnType<typeof createAuth>

export interface AdminGateInput {
  auth: Auth
  db: DB
  /** The caller's request headers — a `Cookie` header is all that is needed. */
  headers: Headers
  /** `ADMIN_EMAILS` (the source of truth); `undefined`/blank means "nobody". */
  adminEmails: string | undefined
}

/**
 * Force a DB-backed session read, which also refreshes the client's cookie.
 *
 * Returns the `Set-Cookie` headers better-auth emitted (or `undefined` when it
 * emitted none), so the caller can forward them: `asResponse: true` is what makes
 * them inspectable instead of only being written through the request context.
 */
async function refreshSession(auth: Auth, headers: Headers): Promise<Headers | undefined> {
  const response = await auth.api.getSession({
    headers,
    query: { disableCookieCache: true },
    asResponse: true,
  })
  const cookies = response.headers.getSetCookie?.() ?? []
  if (cookies.length === 0) return undefined
  const forwarded = new Headers()
  for (const cookie of cookies) forwarded.append('set-cookie', cookie)
  return forwarded
}

/**
 * Returns the admin user, or throws `notFound()` — never a 403: a 403 would
 * confirm that the admin surface exists on this deployment.
 */
export async function assertAdminWith({ auth, db, headers, adminEmails }: AdminGateInput): Promise<SessionUser> {
  // fresh：权限最重的面不吃 cookie 缓存——封禁/降权立即生效（普通页面保留 5 分钟缓存省 D1 读）
  const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } })
  const u = session?.user
  if (!u) throw notFound()

  const user: SessionUser = {
    id: u.id,
    email: u.email,
    name: u.name,
    image: u.image,
    role: u.role,
  }
  if (user.role !== 'admin' && !isAdminEmail(user.email, adminEmails)) throw notFound()

  const sync = await syncAdminRole(db, user, adminEmails)
  if (sync === 'demoted') {
    // Rewrite the session cookie from the demoted row before refusing, and carry
    // it on the thrown 404 so a raw route can forward it (see the module header).
    const refreshed = await refreshSession(auth, headers)
    throw notFound(refreshed ? { headers: refreshed } : undefined)
  }
  if (sync === 'promoted') {
    // Re-read past the cookie cache so the refreshed cookie carries role=admin
    // (otherwise ban/impersonate 403 until it expires). A server fn's response is
    // the framework's, so the plugin-written cookie arrives without help here.
    await refreshSession(auth, headers)
  }
  return user
}
