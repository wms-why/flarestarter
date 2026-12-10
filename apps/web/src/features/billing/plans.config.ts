/**
 * Pricing tiers — the single customization panel for everything plan-shaped.
 *
 * Forkers edit THIS file (plus the `billing.*` copy in the i18n dictionaries and
 * the page-level FAQ in `components/pricing-page.tsx`) to retune tiers, prices,
 * feature bullets, and which vendor sells what. Nothing else in the codebase
 * hardcodes a tier, a price, or a product id. The per-tier `credits.monthlyGrant`
 * is part of the same single customization panel: it is the allowance the
 * credits slice grants once per UTC calendar month to a subscriber on that
 * tier (admins count as enterprise).
 *
 * Data only on purpose: no env, no SDK, no side effects, and no runtime imports
 * (types are erased) — so the server can resolve `productId → tier` on inbound
 * webhooks and the client can render the pricing page without either side
 * dragging in anything else. The pure helpers that read this data
 * (`tierById`, `priceFor`, `tierForProduct`, …) live in `plans.ts`, which
 * re-exports everything here so `@/features/billing/plans` stays the import
 * site. All copy is `LocalizedText` so a tier can be rendered in either locale
 * without a parallel dictionary.
 *
 * Product ids live here rather than in env for the same reason tiers do: one
 * file answers "who can buy what, from whom, for how much". An empty string
 * means "this vendor has no product for this tier/interval yet" and makes that
 * vendor's button disappear from checkout — it is not an error.
 */
import type { Locale } from '@/features/i18n/locale'
import type { ProviderId } from './providers/catalog'

export type Interval = 'monthly' | 'yearly'

/** Paid tiers are ordered: `isAtLeastTier` compares by index in this list. */
export type Plan = 'free' | 'pro' | 'enterprise'
export const PLAN_TIER_ORDER: readonly Plan[] = ['free', 'pro', 'enterprise']

export type LocalizedText = Record<Locale, string>

export interface PlanBullet {
  text: LocalizedText
  /**
   * `false` marks copy for something not shipped yet. The pricing page renders
   * those rows muted with an empty-circle icon under the caption "gray items are
   * on the roadmap but not yet shipped"; the checkout page lists them in a
   * separate "not included yet" block so an order summary never promises them.
   */
  enabled: boolean
}

export interface PlanPrice {
  /** USD. `0` for the free tier. */
  amountUsd: number
  /** Vendor-side product id per provider. Empty string = not configured. */
  productIds: Partial<Record<ProviderId, string>>
}

export interface PlanTier {
  id: Plan
  name: LocalizedText
  summary: LocalizedText
  /** Renders the "Most popular" badge and the primary-card styling. */
  featured: boolean
  monthly: PlanPrice
  yearly: PlanPrice
  bullets: readonly PlanBullet[]
  /**
   * The monthly credit allowance granted to a subscriber on this tier, once
   * per UTC calendar month. Read by the credits slice (`monthlyGrantFor`); kept
   * here so the whole plan shape — including what a tier buys in credits — is
   * tuned from this one file.
   */
  credits: { monthlyGrant: number }
}

/** Every id a vendor must get right for the checkout buttons to work. */
const UNSET = ''

export const planTiers = [
  {
    id: 'free',
    name: { en: 'Free', zh: '免费版' },
    summary: {
      en: 'The complete Apache 2.0 template — a real, deployable app, not a teaser. Clone it and ship.',
      zh: '完整的 Apache 2.0 模板——本身就是个可部署的应用，不是半成品。克隆下来即可上线。',
    },
    featured: false,
    monthly: { amountUsd: 0, productIds: {} },
    yearly: { amountUsd: 0, productIds: {} },
    bullets: [
      { text: { en: 'Complete Apache 2.0 template', zh: '完整 Apache 2.0 模板' }, enabled: true },
      { text: { en: 'Cloudflare Workers one-command deploy', zh: '一条命令部署到 Cloudflare Workers' }, enabled: true },
      { text: { en: 'Auth, D1, KV, R2, admin console', zh: '认证、D1、KV、R2、后台管理' }, enabled: true },
      { text: { en: 'Dark mode + English / Chinese', zh: '暗色模式 + 中英双语' }, enabled: true },
      { text: { en: 'Stripe / Waffo / Creem / PayPal / Dodo billing wired up', zh: '内建 Stripe / Waffo / Creem / PayPal / Dodo 计费' }, enabled: true },
      { text: { en: 'Priority support', zh: '优先支持' }, enabled: false },
      { text: { en: 'Team seats', zh: '团队席位' }, enabled: false },
    ],
    credits: { monthlyGrant: 100 },
  },
  {
    id: 'pro',
    name: { en: 'Pro', zh: 'Pro' },
    summary: {
      en: 'For solo builders and small teams who want the paid modules and a direct line to the maintainers.',
      zh: '面向独立开发者和小型团队：解锁付费模块，并可直接联系维护者。',
    },
    featured: true,
    monthly: {
      amountUsd: 9,
      productIds: {
        // Previously read from STRIPE_PRICE_PRO_MONTHLY / _YEARLY. Price ids are
        // not secrets — they ship to the browser with every checkout — so they
        // live here with the rest of the plan definition.
        stripe: UNSET,
        waffo: UNSET,
        creem: UNSET,
        paypal: UNSET, // must start with `P-` (a PayPal subscription plan id)
        dodo: UNSET, // a Dodo product id (`pdt_…`)
      },
    },
    yearly: {
      amountUsd: 90,
      productIds: { stripe: UNSET, waffo: UNSET, creem: UNSET, paypal: UNSET, dodo: UNSET },
    },
    bullets: [
      { text: { en: 'Everything in the Free tier', zh: '免费版的全部功能' }, enabled: true },
      { text: { en: 'The full Pro area (currently the module gallery)', zh: '完整的 Pro 区（当前是模块展馆）' }, enabled: true },
      { text: { en: 'Every future module update', zh: '所有后续模块更新' }, enabled: true },
      { text: { en: 'Priority support, straight from the maintainers', zh: '维护者直连的优先支持' }, enabled: true },
      { text: { en: 'SSO / SAML + audit log', zh: 'SSO / SAML + 审计日志' }, enabled: false },
      { text: { en: 'White-label (no {app} branding)', zh: '白标（不显示 {app} 品牌）' }, enabled: false },
    ],
    credits: { monthlyGrant: 5_000 },
  },
  {
    id: 'enterprise',
    name: { en: 'Enterprise', zh: '企业版' },
    summary: {
      en: 'For teams that need identity, auditability and an answer-on-a-SLA on top of everything in Pro.',
      zh: '在 Pro 之上补齐身份体系、可审计性与 SLA 承诺的团队方案。',
    },
    featured: false,
    monthly: {
      amountUsd: 39,
      productIds: { stripe: UNSET, waffo: UNSET, creem: UNSET, paypal: UNSET, dodo: UNSET },
    },
    yearly: {
      amountUsd: 390,
      productIds: { stripe: UNSET, waffo: UNSET, creem: UNSET, paypal: UNSET, dodo: UNSET },
    },
    bullets: [
      { text: { en: 'Everything in the Pro tier', zh: 'Pro 版的全部功能' }, enabled: true },
      { text: { en: 'Roadmap items, shipped first', zh: '路线图功能优先交付' }, enabled: true },
      { text: { en: 'SSO / SAML + audit log', zh: 'SSO / SAML + 审计日志' }, enabled: false },
      { text: { en: 'Team seats with role management', zh: '团队席位与角色管理' }, enabled: false },
      { text: { en: '99.9% uptime SLA', zh: '99.9% 可用性 SLA' }, enabled: false },
      { text: { en: 'White-label + shared support channel', zh: '白标 + 专属支持频道' }, enabled: false },
    ],
    credits: { monthlyGrant: 50_000 },
  },
] as const satisfies readonly PlanTier[]

/**
 * Named aliases for the canonical tiers. Prefer these over `planTiers[i]` so a
 * future reshuffle can't silently shift behavior.
 */
export const FREE_TIER = planTiers[0]
export const PRO_TIER = planTiers[1]
export const ENTERPRISE_TIER = planTiers[2]
