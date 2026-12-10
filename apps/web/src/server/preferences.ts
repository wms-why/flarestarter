/**
 * Boot preferences: what the root route needs before it can render, in one round
 * trip.
 *
 * Two rules govern this module.
 *
 * **One server fn, not two.** The root loader used to await `getPreferences()`
 * and then `getOptionalUser()` — a request waterfall in front of *every* page.
 * `getBootState()` answers both in one RPC (and internally reads the session
 * only once), so the shell waits for a single hop.
 *
 * **Only public flags in the payload.** `creditsEnabled` is safe to hand to any
 * visitor; the Rust core switch is *not* (its very existence is information about
 * the deployment). `adminFlags` therefore comes back populated only for a
 * verified admin, and `{ rustEnabled: false }` for everyone else. Never widen this
 * to `resolvePublicFlags` + a raw env read "for convenience".
 *
 * The body lives in `boot-state.server.ts`; this module is the client-visible
 * shell of the server fn (the root route imports it from a browser bundle).
 */
import { createServerFn } from '@tanstack/react-start'
import type { AdminFlags, PublicFlags } from '@/lib/features'
import type { SessionUser } from '@/features/auth/readUser.server'
export interface BootState {
  theme: 'light' | 'dark'
  themeFromCookie: boolean
  user: SessionUser | null
  publicFlags: PublicFlags
  adminFlags: AdminFlags
}

/**
 * Everything the root route renders with: theme cookie, session user, and the
 * two flag sets (public for everyone, admin-only for verified admins).
 *
 * This is the only flag-bearing boot RPC. A layout that needs `creditsEnabled`
 * gets it from its own context fn (`getAppContext` for `/app`, `getAdminContext`
 * for `/admin`), which keeps "one layout, one round trip" without adding a
 * second public-flags endpoint.
 */
export const getBootState = createServerFn({ method: 'GET' }).handler(
  async (): Promise<BootState> => {
    const { readBootState } = await import('./boot-state.server')
    return readBootState()
  },
)
