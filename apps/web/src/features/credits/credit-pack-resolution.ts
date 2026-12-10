/**
 * Credit-pack purchasing permission — the env-aware half of "buy credits".
 *
 * Split out of `credits.core.ts` in Phase 4. The pure core answers *what* a
 * product id is (`classifyPurchase`); this module answers *whether a vendor is
 * allowed to sell it right now*, which needs the provider registry (the
 * `BILLING_PROVIDERS` switch and secret presence). Keeping both in one file
 * created a real module cycle:
 *
 *     billing/providers/*.ts → credits/credits.core.ts → billing/providers/registry.ts → billing/providers/*.ts
 *
 * Every provider adapter calls `classifyPurchase` at webhook time, so the core
 * must stay a leaf. `resolveCreditPack` is only ever called from server entry
 * points (`billing.server.ts`, `credits.serverfn.ts`), so it moved here — one
 * dependency direction: credits → billing, never back.
 */
import type { BillingEnv } from '../billing/providers/registry'
import { disabledProviderReason, hasRequiredSecrets } from '../billing/providers/registry'
import type { ProviderId } from '@/lib/billing-providers'
import type { CreditPack } from './credit-packs'

export type PackResolution = { ok: true; productId: string } | { ok: false; reason: string }

/**
 * The single authority on "can this vendor sell this credit pack?".
 *
 * Checks, in order: the provider switch → the vendor's secrets → the pack's
 * configured product id for that vendor → and finally the PayPal `P-` guard
 * (a `P-` prefixed id is a subscription plan id and would take the subscription
 * path, not the credit path). `reason` is operator-actionable English, matching
 * `resolvePurchase`.
 */
export function resolveCreditPack(env: BillingEnv, pack: CreditPack, provider: ProviderId): PackResolution {
  const notForSale = disabledProviderReason(env, provider)
  if (notForSale) return { ok: false, reason: notForSale }

  if (!hasRequiredSecrets(env, provider)) {
    return { ok: false, reason: `Provider "${provider}" is enabled but its secrets are not set on this Worker.` }
  }

  const productId = pack.productIds[provider]
  if (!productId) {
    return { ok: false, reason: `Provider "${provider}" does not sell the "${pack.id}" credit pack.` }
  }

  // PayPal routes on the `P-` prefix. An id without it silently becomes a
  // one-time order that PayPal then rejects, so refuse it up front — the same
  // guard `resolvePurchase` applies to subscription plans.
  if (provider === 'paypal' && productId.startsWith('P-')) {
    return {
      ok: false,
      reason: `The PayPal product id for the "${pack.id}" credit pack must not start with "P-" (that is a subscription plan id); plans.config.ts has "${productId}".`,
    }
  }

  return { ok: true, productId }
}
