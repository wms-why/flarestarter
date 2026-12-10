import { tierById, priceFor, formatUsd, annualSavingsPct, localize, type Interval, type LocalizedText } from './plans'
// 非 React 路径：locale 由调用方传入（checkout 的 loader），只取 billing 一个切片，
// 比 import 整份 `dictionaries`（含 email 文案）小一个数量级。组件里仍必须走 t()。
// eslint-disable-next-line no-restricted-imports
import { en as billingEn, type Dict as BillingDict } from './i18n/en'
// eslint-disable-next-line no-restricted-imports
import { zh as billingZh } from './i18n/zh'
import { normalizeLocale, type Locale } from '@/features/i18n/locale'

const BILLING_DICTS: Record<Locale, BillingDict> = { en: billingEn, zh: billingZh }

/**
 * Everything the checkout page needs to describe an order, computed once on the
 * server so the component renders rather than re-derives.
 *
 * Splitting this out keeps the pricing math testable without a router, a DB, or
 * a React tree — and guarantees the price shown is the price that was charged,
 * because both come from the same `plans.config.ts` lookup.
 */
export interface OrderSummary {
  tierId: string
  tierName: string
  summary: string
  featured: boolean
  interval: Interval
  /** Display price for the selected interval, already formatted (`"$9"`). */
  amount: string
  /** Per-interval cadence suffix, e.g. `" / month"`. Empty for free tiers. */
  cadence: string
  /** The other interval's offer, or null when there is nothing to offer. */
  alternate: { amount: string; cadence: string; savingsPct: number | null } | null
  /** What the buyer actually gets — roadmap copy deliberately excluded. */
  benefits: string[]
  /** Announced but not shipped; shown separately so the order summary never
   *  implies these come with the purchase. */
  roadmap: string[]
}

export function buildOrderSummary(tierId: string | null | undefined, interval: Interval, locale: Locale | string): OrderSummary | null {
  const loc = normalizeLocale(locale)
  const tier = tierById(tierId)
  if (!tier) return null

  const price = priceFor(tier, interval)
  const other: Interval = interval === 'monthly' ? 'yearly' : 'monthly'
  const otherPrice = priceFor(tier, other)
  // A property of the tier, not of the selected interval: the monthly view must
  // still advertise "or $90 / year — save 17%", exactly as the pricing card does.
  const savingsPct = annualSavingsPct(tier)

  // 节奏后缀也是文案，跟 perMonth/perYear 共用一份字典，别在代码里写双语字面量。
  const billing = BILLING_DICTS[loc]
  const cadence = (i: Interval): string => {
    if (tier.id === 'free') return ''
    return ` ${i === 'monthly' ? billing.billing.perMonth : billing.billing.perYear}`
  }

  // The free tier has no interval, so offering "or $0 / year" would be noise.
  const hasAlternate = tier.id !== 'free' && otherPrice.amountUsd > 0

  return {
    tierId: tier.id,
    tierName: localize(tier.name, loc),
    summary: localize(tier.summary, loc),
    featured: tier.featured,
    interval,
    amount: formatUsd(price.amountUsd),
    cadence: cadence(interval),
    alternate: hasAlternate
      ? {
        amount: formatUsd(otherPrice.amountUsd),
        cadence: cadence(other),
        savingsPct: savingsPct,
      }
      : null,
    benefits: tier.bullets.filter((b) => b.enabled).map((b) => localize(b.text as LocalizedText, loc)),
    roadmap: tier.bullets.filter((b) => !b.enabled).map((b) => localize(b.text as LocalizedText, loc)),
  }
}
