import { createServerFn } from '@tanstack/react-start'
import { redirect } from '@tanstack/react-router'
import { localeRouteParams, normalizeLocale } from '@/features/i18n/locale'
import { authMiddleware } from '@/server/middleware'
import type { Entitlement } from './entitlement'

/**
 * Server fns for "what do I pay for", used by layouts and hard-gated routes.
 *
 * Both declare `authMiddleware`: the session read and the "not signed in" branch
 * live there (one implementation, locale preserved), so a handler only has to
 * answer the entitlement question. `locale` stays on the input because the
 * middleware prefers the caller's language over the `locale` cookie, and because
 * `requireProPlan` needs it for the pricing redirect.
 */
const localeInput = (d?: { locale?: string }) => ({ locale: normalizeLocale(d?.locale) })

export const getEntitlement = createServerFn({ method: 'GET' })
  .middleware([authMiddleware])
  .validator(localeInput)
  .handler(async ({ context }): Promise<Entitlement> => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { getEntitlementFor } = await import('./billing.server')
    return getEntitlementFor(createDb(env.DB), context.user.id)
  })

/** Guard: require Pro access. Redirects to /pricing if not Pro (admins pass — role outranks the paywall). */
export const requireProPlan = createServerFn({ method: 'GET' })
  .middleware([authMiddleware])
  .validator(localeInput)
  .handler(async ({ data, context }): Promise<Entitlement> => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { getEntitlementFor } = await import('./billing.server')
    const { hasProAccess } = await import('./entitlement')
    const ent = await getEntitlementFor(createDb(env.DB), context.user.id)
    if (!hasProAccess(context.user.role, ent)) {
      throw redirect({ to: '/{-$locale}/pricing', params: localeRouteParams(data.locale) })
    }
    return ent
  })

/**
 * Factory wrapper for backward-compat with T9 usage.
 * Only 'pro' is supported (the single paid plan).
 */
export const requirePlan = (_plan: 'pro') => requireProPlan
