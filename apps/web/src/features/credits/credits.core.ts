/**
 * Credits core — the pure, node-testable half of the credits slice.
 *
 * No env, no SDK, no DB. It answers the pure questions: which UTC month a
 * timestamp falls in, how many credits each plan grants monthly, how an
 * inbound purchase classifies, and whether a vendor is allowed to sell a
 * given credit pack.
 */
import type { Plan, PlanTier } from '../billing/plans'
import { planTiers } from '../billing/plans'
import type { Locale } from '@/features/i18n/locale'
import type { ProviderId } from '@/lib/billing-providers'
import type { CreditPack } from './credit-packs'
import { packForProduct } from './credit-packs'

/** One demo task costs this many credits. */
export const DEMO_TASK_COST = 5

/**
 * Every ledger `kind`, in the order a reader expects to scan them.
 *
 * The DB stores these as bare strings. This list is the runtime mirror used by
 * the UI to turn a row's `kind` into an i18n key, so a new kind added to the
 * schema fails to render as a raw identifier rather than silently showing
 * English. Keep it in sync with `CreditLedgerKind`.
 */
export const CREDIT_LEDGER_KINDS = [
  'grant.monthly',
  'grant.upgrade',
  'purchase',
  'consume',
  'refund',
  'adjust',
] as const

export type CreditLedgerKindName = (typeof CREDIT_LEDGER_KINDS)[number]

/**
 * UTC calendar month as `YYYY-MM`.
 *
 * The period is UTC by design: grants are accounted per calendar month, and
 * mixing in the user's timezone would make "when did this user last get paid"
 * depend on where they happened to be. Keep it boring and deterministic.
 */
export function periodKeyFor(now: number): string {
  const d = new Date(now)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/**
 * Monthly grant for a plan, read from the plan tier itself.
 *
 * `plans.config.ts` is the single source of truth for how many credits a plan grants —
 * the number lives on the tier (`credits.monthlyGrant`) next to its name and
 * price, so this slice must not keep a second copy of it.
 */
export function monthlyGrantFor(plan: Plan): number {
  const tier = planTiers.find((t) => t.id === plan)
  return tier?.credits.monthlyGrant ?? 0
}

/**
 * The plan credits are granted for a user.
 *
 * Admins bypass the paywall (aligned with `hasProAccess`), so they are granted
 * at the enterprise tier. Everyone else uses their subscription plan.
 */
export function effectivePlanForCredits(role: string | null | undefined, plan: Plan): Plan {
  return role === 'admin' ? 'enterprise' : plan
}

/**
 * Upgrade proration for the current month.
 *
 * The monthly grant is a fixed allowance; upgrading mid-period should top it up
 * to the new tier's allowance rather than wait for next month. If the old tier
 * already granted at least the new tier's allowance, there is nothing to add.
 */
export function upgradeDeltaFor(prevPeriodGrant: number, newPlan: Plan): number {
  return Math.max(0, monthlyGrantFor(newPlan) - prevPeriodGrant)
}

/**
 * Classification of an inbound purchase event.
 *
 * `credits` when the product id maps to a credit pack, `lifetime` for a
 * subscription/plan purchase (routed to billing), `unknown` when the product
 * id is not ours at all.
 */
export type PurchaseClass =
  | { kind: 'credits'; pack: CreditPack }
  | { kind: 'lifetime' }
  | { kind: 'unknown' }

/**
 * Classify a purchase by provider + product id.
 *
 * The product id is the single authority (see `packForProduct`); metadata is
 * not consulted. A null/empty product id is `unknown`, not `lifetime`, because
 * "no product id at all" cannot prove a plan purchase either.
 */
export function classifyPurchase(providerId: ProviderId, productId: string | null | undefined): PurchaseClass {
  const pack = packForProduct(providerId, productId)
  if (pack) return { kind: 'credits', pack }
  // A non-empty product id that is not a credit pack is a plan/lifetime buy.
  // An empty one is unknown — we have no evidence of what was purchased.
  return productId ? { kind: 'lifetime' } : { kind: 'unknown' }
}

// `resolveCreditPack` — the *permission* half of pack purchasing — deliberately
// does NOT live here. It needs the provider registry (switches + secret
// presence), and every provider adapter imports `classifyPurchase` from this
// module; keeping the registry import here would rebuild the
// `providers/* → credits.core → providers/registry → providers/*` cycle that
// Phase 4 removed. It now lives in `./credit-pack-resolution.ts`, which only
// server-side callers (billing.server, credits.serverfn) reach.

// Re-exported so callers can reach the tier type without a second import.
export type { Plan, PlanTier, Locale, ProviderId }
