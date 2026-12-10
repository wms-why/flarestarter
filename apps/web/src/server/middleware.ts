/**
 * Reusable TanStack Start **server-fn middlewares** — the gates that used to be
 * copy-pasted as the first two statements of every handler.
 *
 * A server fn is a network endpoint: `assertAdmin()` at the top of each handler
 * worked, but it was a convention, and conventions decay — one new admin fn that
 * opens with `getCredits()` instead of the gate is an authorisation bug nobody
 * reviews for. Declaring the gate in `.middleware([...])` puts it in the
 * function's *type*: a handler that forgot it still works, but the reviewer (and
 * `src/architecture.node.test.ts`, which parses every server fn in
 * `features/admin/**`, `features/rust/**` and `features/credits/**`) can see the
 * difference in one line.
 *
 * Three middlewares, in the order they compose:
 *
 *  - {@link authMiddleware} — `readUser()`, redirect to login when absent. The
 *    locale rides along (via `loginRedirect`), so an expired session on `/zh/…`
 *    returns to the Chinese form rather than the English one.
 *  - {@link adminMiddleware} — `assertAdmin()`: fresh DB session, `ADMIN_EMAILS`
 *    sync, `notFound()` for anyone who is not an admin. **Always first**: a
 *    non-admin must learn nothing, not even whether the feature below exists.
 *  - {@link requireFeature} — the `lib/features.ts` registry check, `notFound()`
 *    when the operator switched the slice off. Optional integrations are opt-in,
 *    and a switched-off feature must not answer requests at all.
 *
 * `notFound()` (not a redirect, not a 403) for both gates: the URL of a feature
 * this deployment does not run should leave no trace, and "404" is the only
 * answer that does not confirm the surface exists.
 */
import { createMiddleware } from '@tanstack/react-start'
import { notFound } from '@tanstack/react-router'
import { getCookie } from '@tanstack/react-start/server'
import { env } from '@/lib/env'
import { isFeatureEnabled, type FeatureFlagId } from '@/lib/features'
import { readUser } from '@/features/auth/readUser.server'
import { loginRedirect } from '@/features/auth/login-redirect'
import { assertAdmin } from '@/features/admin/assert-admin.server'

/**
 * Resolve the calling user, or send them to the login page.
 *
 * Adds `{ user }` to the handler context, so handlers stop calling `readUser()`
 * themselves (and stop re-implementing the redirect, locale bug included).
 *
 * The locale comes from the server fn's own input when it has one, then from the
 * `locale` cookie the locale layout keeps in sync, then the default locale — the
 * same answer `requireUser({ data: { locale } })` gave callers who remembered to
 * thread it, without requiring every new fn to remember.
 *
 * Note on ordering: a server fn's `.validator()` runs **after** its middleware
 * (the handler is the last middleware in the chain), so `data` here is the raw
 * caller input. This middleware therefore only reads `locale`, and hands it to
 * `normalizeLocale()` rather than trusting its type.
 */
export const authMiddleware = createMiddleware({ type: 'function' }).server(
  async ({ data, next }) => {
    const user = await readUser()
    if (!user) {
      const fromInput = (data as { locale?: unknown } | undefined)?.locale
      throw loginRedirect(fromInput ?? getCookie('locale'))
    }
    return next({ context: { user } })
  },
)

/**
 * Admin-only, 404 for everyone else. Adds `{ adminUser }` to the context.
 *
 * This is the *only* admin gate: it delegates to `assertAdmin()`, which is also
 * what raw server routes (`/api/auth/$`) and CSV exports call, so there is one
 * definition of "admin" (fresh session + `ADMIN_EMAILS` sync + demotion
 * invalidation) in the codebase.
 */
export const adminMiddleware = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  const adminUser = await assertAdmin()
  return next({ context: { adminUser } })
})

/**
 * 404 unless `flag` is switched on for this deployment.
 *
 * On an admin surface this goes **after** `adminMiddleware`: the other order
 * would answer "feature off" to a non-admin, which is information.
 */
export function requireFeature(flag: FeatureFlagId) {
  return createMiddleware({ type: 'function' }).server(async ({ next }) => {
    if (!isFeatureEnabled(flag, env)) throw notFound()
    return next()
  })
}
