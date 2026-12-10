/**
 * Server-only implementation of the root route's boot payload.
 *
 * The root route (`routes/__root.tsx`) is bundled for the browser, so it cannot
 * read `@/lib/env` (which re-exports `cloudflare:workers`) — that is why the boot
 * state travels over a server-fn boundary at all. Splitting the body out into a
 * `.server.ts` module keeps the client graph to one dynamic import *and* lets the
 * real work run in parallel: the theme cookie is synchronous, and the session
 * read is the only IO.
 *
 * **Public vs admin flags are separated here, not at the call sites.** Every
 * visitor gets `publicFlags` (`creditsEnabled`). `adminFlags` (`rustEnabled`)
 * exists only when the caller is an admin by *both* the session role and
 * `ADMIN_EMAILS` — the env list is the source of truth, so removing an email
 * takes the flag away on the very next request, cookie cache or not.
 *
 * The check is deliberately cheaper than `assertAdmin()`: this runs on every page
 * load, so it must not write to D1 (`syncAdminRole`) the way the admin gate does.
 * It only decides whether to render the Rust nav entry; the route and every
 * server fn behind it re-run the full gate (`adminMiddleware`).
 */
import { getCookie } from '@tanstack/react-start/server'
import { env } from '@/lib/env'
import { resolveAdminFlags, resolvePublicFlags, type AdminFlags, type PublicFlags } from '@/lib/features'
import { readUser, type SessionUser } from '@/features/auth/readUser.server'
import { isAdminEmail } from '@/features/admin/is-admin'

export interface BootState {
  theme: 'light' | 'dark'
  /** true = the visitor explicitly picked a theme (cookie present);
   *  false = `theme` is only the SSR fallback, the client keeps following the OS. */
  themeFromCookie: boolean
  user: SessionUser | null
  /** Safe for any visitor — the only flag set a page may render directly. */
  publicFlags: PublicFlags
  /** Empty (`rustEnabled: false`) for anonymous and non-admin visitors. */
  adminFlags: AdminFlags
}

export async function readBootState(): Promise<BootState> {
  // Theme resolution: explicit cookie > system preference > dark (brand default).
  // The server only sees the cookie; for cookie-less visitors a pre-paint inline
  // script in __root flips to light when `prefers-color-scheme: light` — so the
  // SSR fallback here stays dark and first-time visitors follow their OS.
  const cookie = getCookie('theme')
  const themeFromCookie = cookie === 'light' || cookie === 'dark'

  const user = await readUser()

  const publicFlags = resolvePublicFlags(env)
  // `resolveAdminFlags({})` is the same set with every switch off — using the
  // resolver instead of a literal keeps "no admin flags leak" true when a second
  // admin-only flag is added to the registry.
  const adminFlags: AdminFlags =
    user && user.role === 'admin' && isAdminEmail(user.email, env.ADMIN_EMAILS)
      ? resolveAdminFlags(env)
      : resolveAdminFlags({})

  return {
    theme: cookie === 'light' ? 'light' : 'dark',
    themeFromCookie,
    user,
    publicFlags,
    adminFlags,
  }
}
