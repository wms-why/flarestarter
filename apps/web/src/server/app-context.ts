/**
 * The `/app` layout's context: who you are, what you pay for, and the public
 * flags — in **one** RPC.
 *
 * Before this fn the layout's `beforeLoad` fired three server fns in parallel
 * (`requireUser`, `getEntitlement`, `getPublicFlags`). That is three round trips
 * per navigation, two of which call `readUser()` — the same session read twice —
 * and, worse, two of which can throw their own login redirect, so a signed-out
 * visitor racing them could produce two redirects from one navigation.
 *
 * It mirrors `getAdminContext` (`features/admin/middleware.ts`) deliberately: a
 * layout asks one server fn for everything it needs, the gate lives in the
 * middleware, and the handler does one session read plus one entitlement query.
 *
 * `authMiddleware` owns the "not signed in" branch — including the locale — so
 * this module never builds a redirect by hand (that is how locale prefixes used to
 * get dropped).
 */
import { createServerFn } from '@tanstack/react-start'
import { normalizeLocale } from '@/features/i18n/locale'
import { resolvePublicFlags, type PublicFlags } from '@/lib/features'
import { authMiddleware } from '@/server/middleware'
// Type-only imports: erased at build time, so the client bundle never sees the
// session/entitlement modules.
import type { SessionUser } from '@/features/auth/readUser.server'
import type { Entitlement } from '@/features/billing/entitlement'

export interface AppContext {
  user: SessionUser
  ent: Entitlement
  /** Public flags only — the admin set never travels outside an admin gate. */
  publicFlags: PublicFlags
}

export const getAppContext = createServerFn({ method: 'GET' })
  .middleware([authMiddleware])
  .validator((d?: { locale?: string }) => ({ locale: normalizeLocale(d?.locale) }))
  .handler(async ({ context }): Promise<AppContext> => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { getEntitlementFor } = await import('@/features/billing/billing.server')
    const ent = await getEntitlementFor(createDb(env.DB), context.user.id)
    return { user: context.user, ent, publicFlags: resolvePublicFlags(env) }
  })
