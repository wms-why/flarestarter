import { createFileRoute, Outlet } from '@tanstack/react-router'
import { getAppContext, type AppContext } from '@/server/app-context'

/**
 * Layout for every signed-in surface under `/app`.
 *
 * It exists so the four children stop repeating the same RPCs. Before this
 * route each of `/app`, `/app/account`, `/app/pro` and `/app/credits` awaited
 * `requireUser()` + `getEntitlement()` in its own loader — same work, four
 * copies, and a per-page chance to forget the locale argument (or the paid-tier
 * check). Now everything runs once, in `beforeLoad`, and children read
 * `{ user, ent, publicFlags }` from the route context.
 *
 * **One server fn, not three.** `getAppContext` (`src/server/app-context.ts`)
 * resolves the session once, reads the entitlement once and returns the public
 * flags with them. The earlier `Promise.all([requireUser, getEntitlement,
 * getPublicFlags])` was three round trips that called `readUser()` twice — and,
 * for a signed-out visitor, raced two independent login redirects.
 *
 * `beforeLoad` (not `loader`) on purpose: all matching `beforeLoad`s complete
 * before any loader runs, so no child loader can execute for a visitor who is
 * about to be redirected to the login page.
 *
 * `publicFlags.creditsEnabled` decides whether `/app/credits` exists and whether
 * the account page fetches a credits summary — a *public* flag, so it is safe in
 * a payload any signed-in user sees (unlike `adminFlags`, which the root route
 * only fills for admins).
 *
 * `noindex` lives here as well: every page under `/app` is private, and one
 * declaration cannot be forgotten by a new child.
 */
export const Route = createFileRoute('/{-$locale}/app')({
  head: () => ({ meta: [{ name: 'robots', content: 'noindex' }] }),
  beforeLoad: ({ params }): Promise<AppContext> =>
    getAppContext({ data: { locale: (params as { locale?: string }).locale } }),
  component: () => <Outlet />,
})
