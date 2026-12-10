import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { localizePath, normalizeLocale } from '@/features/i18n/locale'
import { authMiddleware } from '@/server/middleware'
import type { Interval } from './plans'
import { isProviderId } from './providers/catalog'
import type { BillingEnv } from './providers/registry'

/**
 * Every fn here is authenticated, so each declares `.middleware([authMiddleware])`
 * and reads `context.user`; the middleware owns the "not signed in" branch
 * (including the locale, from the input when present and from the `locale` cookie
 * otherwise). Hand-written `readUser()` + `loginRedirect()` per handler was three
 * chances to forget one of them.
 *
 * `locale` also stays on the input: the pricing page and the checkout form pass
 * the language they rendered in so a stale session returns to the matching form.
 */
const localeSchema = z.string().max(35).optional()

/** `Interval` as a runtime enum — a hand-crafted POST used to reach `priceFor` unchecked. */
const intervalSchema = z.enum(['monthly', 'yearly'] satisfies [Interval, Interval])

/** Begin a hosted checkout for a tier at an interval through one vendor. */
export const startCheckout = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .validator(
    z.object({
      tier: z.string().min(1).max(100),
      interval: intervalSchema,
      provider: z.string().min(1).max(50),
      locale: localeSchema,
    }),
  )
  .handler(async ({ data, context }) => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { startCheckout: begin } = await import('./billing.server')
    const { tierById, hasCheckout, priceFor } = await import('./plans')
    const { getBillingProvider, resolvePurchase } = await import('./providers/registry')

    const user = context.user

    const billingEnv = env as unknown as BillingEnv
    const tier = tierById(data.tier)
    if (!tier) throw new Error(`Unknown tier: ${data.tier}`)
    if (!isProviderId(data.provider)) throw new Error(`Unknown payment provider: ${data.provider}`)
    if (!hasCheckout(tier, data.interval)) {
      throw new Error(`${tier.id} has no ${data.interval} checkout configured`)
    }
    // The checkout page renders its buttons from `resolvePurchase` too, so the
    // verdict here and the one the buyer saw are the same computation. It is
    // still the security boundary: a hand-crafted POST cannot buy through a
    // vendor that is switched off, unconfigured, or not selling this tier.
    const resolved = resolvePurchase(billingEnv, tier, data.interval, data.provider)
    if (!resolved.ok) throw new Error(resolved.reason)
    const { productId } = resolved

    const base = new URL(env.BETTER_AUTH_URL).origin
    const locale = normalizeLocale(data.locale)
    // PayPal derives its cancel URL from this one by swapping the marker, so the
    // marker must be present.
    const successUrl = `${base}${localizePath(locale, '/app')}?checkout=success`
    const cancelUrl = `${base}${localizePath(locale, '/checkout')}?tier=${tier.id}&interval=${data.interval}`

    return begin(
      createDb(env.DB),
      getBillingProvider(billingEnv, data.provider),
      user,
      productId,
      successUrl,
      cancelUrl,
      Date.now(),
      'subscription',
      tier.id,
      // The tier's own price, from the single pricing panel. PayPal's Orders v2
      // requires an amount when a tier is sold as a one-time purchase
      // (`mode: 'payment'`); the subscription path ignores it, and the other
      // vendors price the product server-side.
      priceFor(tier, data.interval).amountUsd,
    )
  })

/** Open the vendor's hosted customer portal. Input is locale-only. */
export const portal = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .validator(z.object({ locale: localeSchema }).optional())
  .handler(async ({ context }) => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { openPortal, getProviderForUser } = await import('./billing.server')
    const user = context.user
    const provider = await getProviderForUser(createDb(env.DB), user.id)
    if (!provider?.ok) throw new Error(provider ? provider.reason : 'No subscription for this account')
    const base = new URL(env.BETTER_AUTH_URL).origin
    return openPortal(createDb(env.DB), provider.value, user.id, `${base}/app/account`)
  })

/** In-app cancel for vendors without a customer portal. Input is locale-only. */
export const cancelSubscription = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .validator(z.object({ locale: localeSchema }).optional())
  .handler(async ({ context }) => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { cancelSubscriptionForUser, getProviderForUser } = await import('./billing.server')
    const user = context.user
    const db = createDb(env.DB)
    const provider = await getProviderForUser(db, user.id)
    if (!provider?.ok) throw new Error(provider ? provider.reason : 'No subscription for this account')
    const { cancelMode } = await cancelSubscriptionForUser(db, provider.value, user.id, Date.now())
    return { cancelMode }
  })
