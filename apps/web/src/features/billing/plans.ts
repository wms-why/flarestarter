/**
 * Pure helpers over the tier table in `plans.config.ts`.
 *
 * The tier data itself — ids, prices, product ids, bullets, credit grants —
 * lives in `plans.config.ts`, which is the file a fork edits. This module is
 * what everything else imports: it re-exports that data and every type (so
 * `@/features/billing/plans` stays the one import site) and adds the derived
 * questions the server and the UI ask of it.
 *
 * Pure on purpose: no env, no SDK, no side effects, but it does pull in
 * `interpolate()` for `localize()`, hence the split — `plans.config.ts` has no
 * runtime imports at all, so anything that only needs the tier table (webhook
 * adapters, env validation) never loads i18n.
 */
import { interpolate, type Locale } from '@/features/i18n/locale'
import { PROVIDER_IDS, type ProviderId } from './providers/catalog'
import {
  ENTERPRISE_TIER,
  FREE_TIER,
  PLAN_TIER_ORDER,
  PRO_TIER,
  planTiers,
  type Interval,
  type LocalizedText,
  type Plan,
  type PlanBullet,
  type PlanPrice,
  type PlanTier,
} from './plans.config'

export { ENTERPRISE_TIER, FREE_TIER, PLAN_TIER_ORDER, PRO_TIER, planTiers }
export type { Interval, LocalizedText, Plan, PlanBullet, PlanPrice, PlanTier }

/** Look up a tier by its stable id. Unknown ids yield `undefined` so loaders branch. */
export function tierById(id: string | null | undefined): PlanTier | undefined {
  if (!id) return undefined
  return planTiers.find((tier) => tier.id === id)
}

/**
 * Narrow an untrusted string (a DB column, a webhook metadata field) to a Plan.
 *
 * The entitlement layer and all three adapters need this exact test, and
 * `PLAN_TIER_ORDER` is the single definition of which ids exist — so it lives
 * here rather than being re-derived as a `Set` in five places.
 */
export function asPlan(value: unknown): Plan | null {
  return typeof value === 'string' && (PLAN_TIER_ORDER as readonly string[]).includes(value)
    ? (value as Plan)
    : null
}

/** True when `actual` is the same tier as, or higher than, `required`. */
export function isAtLeastTier(actual: Plan, required: Plan): boolean {
  return PLAN_TIER_ORDER.indexOf(actual) >= PLAN_TIER_ORDER.indexOf(required)
}

/**
 * The tier ids that count as paid access — i.e. every tier at or above `pro`.
 *
 * Exists because `applyDomainEvent` has to express `isActivePro`'s plan test as
 * a SQL predicate (`plan IN (...)`). Deriving it here keeps the two in step, and
 * the explicit guard is load-bearing: a renamed `pro` would make `indexOf`
 * return -1, silently demoting the list to `[enterprise]` and re-firing the
 * activation hook for every Pro row on every event.
 */
export function paidPlanIds(): Plan[] {
  const from = PLAN_TIER_ORDER.indexOf('pro')
  if (from < 0) throw new Error(`PLAN_TIER_ORDER must contain "pro" (got ${PLAN_TIER_ORDER.join(', ')})`)
  return PLAN_TIER_ORDER.slice(from)
}

export function priceFor(tier: PlanTier, interval: Interval): PlanPrice {
  return interval === 'yearly' ? tier.yearly : tier.monthly
}

/**
 * Vendor ids that have at least one product configured anywhere in `planTiers`.
 *
 * Used by `env-validate` to catch the single most damaging operator mistake —
 * deploying with a provider's secrets set but every `productIds` entry still
 * empty. Nothing errors at boot, every webhook verifies fine, the pricing page
 * renders — and then a paying customer is charged and silently granted nothing,
 * because `tierForProduct` cannot resolve their price id.
 */
export function configuredProviders(): ProviderId[] {
  return PROVIDER_IDS.filter((id) => planTiers.some((tier) =>
    !!priceFor(tier, 'monthly').productIds[id] || !!priceFor(tier, 'yearly').productIds[id]))
}

/** The first `productId` entries for a provider, for log/error messages. */
export function configuredProductIds(id: ProviderId): string[] {
  return planTiers.flatMap((tier) => [priceFor(tier, 'monthly').productIds[id], priceFor(tier, 'yearly').productIds[id]])
    .filter((v): v is string => !!v)
}

/** Whether any vendor sells this tier at this interval — i.e. it has a checkout. */
export function hasCheckout(tier: PlanTier, interval: Interval): boolean {
  return Object.values(priceFor(tier, interval).productIds).some((id) => !!id)
}

/**
 * Resolve an inbound webhook's vendor product id back to the tier that sold it.
 * This is how the server turns "Creem says order PROD_X completed" into "grant
 * enterprise" without the webhook trusting anything the client sent.
 */
export function tierForProduct(providerId: ProviderId, productId: string | null | undefined): PlanTier | undefined {
  if (!productId) return undefined
  return planTiers.find((tier) => priceFor(tier, 'monthly').productIds[providerId] === productId
    || priceFor(tier, 'yearly').productIds[providerId] === productId)
}

/** `$9` / `$9.9` / `$90` — no forced decimals, matching the pricing cards. */
export function formatUsd(amountUsd: number): string {
  return `$${amountUsd.toFixed(2).replace(/\.?0+$/, '')}`
}

/**
 * Percent saved by paying yearly, or `null` when the comparison is meaningless
 * (free tier, or a yearly price that isn't actually discounted).
 */
export function annualSavingsPct(tier: PlanTier): number | null {
  const { amountUsd: monthly } = tier.monthly
  if (monthly <= 0) return null
  const full = monthly * 12
  if (tier.yearly.amountUsd <= 0 || tier.yearly.amountUsd >= full) return null
  return Math.round((1 - tier.yearly.amountUsd / full) * 100)
}

/** What the buyer actually gets — roadmap bullets deliberately excluded. */
export function includedBullets(tier: PlanTier): readonly PlanBullet[] {
  return tier.bullets.filter((b) => b.enabled)
}

/** Announced but not shipped. Kept out of the order summary's "you get" list. */
export function roadmapBullets(tier: PlanTier): readonly PlanBullet[] {
  return tier.bullets.filter((b) => !b.enabled)
}

/**
 * 取某个 locale 的文案。
 *
 * 这里额外走一次 `interpolate()` 的**全局插值**：套餐文案（`LocalizedText`）不是 i18n
 * 字典，但里面同样允许写 `{app}`（例如「白标：不显示 {app} 品牌」）。所有套餐文案
 * 都从这个函数取出，所以在这里统一解析一次就够了——不要在调用点各写各的。
 */
export function localize(text: LocalizedText, locale: Locale): string {
  return interpolate(text[locale] ?? text.en)
}

export type { ProviderId }
export { PROVIDER_IDS }
