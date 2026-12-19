import { asPlan, isAtLeastTier, type Plan } from './plans'
import type { ProviderId } from './providers/catalog'

export type { Plan }
export interface Entitlement {
  plan: Plan
  status: string
  isActive: boolean
  currentPeriodEnd: number | null
  lifetime: boolean
  paymentFailed: boolean
  /** Which vendor owns this subscription — decides portal vs in-app cancel. */
  provider: ProviderId | null
}

// occurredAt（vendor event 的创建时间，epoch ms）：订阅流事件参与乱序守卫——provider 不保证
// 投递顺序，apply 时丢弃比行上 lastEventAt 更旧的事件。购买类事件是绝对事实，不参与此序。
//
// userId vs customerId：Dodo 有我们能预创建的 customer（为了开门户），其余厂商的
// webhook 回带下单时写进 metadata 的 userId，所以定位订单优先按 userId，其次按 customerId。
// 两者皆无 = 无法归属的事件，apply 直接忽略。
export type DomainEvent =
  | { type: 'subscription.upserted'; eventId: string; providerId: ProviderId; userId: string | null; customerId: string | null; subscriptionId: string; status: string; plan: Plan | null; productId: string | null; currentPeriodEnd: number | null; cancelAtPeriodEnd: boolean; occurredAt?: number }
  | { type: 'subscription.deleted'; eventId: string; providerId: ProviderId; userId: string | null; customerId: string | null; subscriptionId: string; occurredAt?: number }
  | { type: 'purchase.completed'; eventId: string; providerId: ProviderId; userId: string | null; customerId: string | null; plan: Plan | null; productId: string | null; paymentRef: string | null }
  | { type: 'credits.purchased'; eventId: string; providerId: ProviderId; userId: string | null; packId: string | null; paymentRef: string | null }
  | { type: 'purchase.refunded'; eventId: string; providerId: ProviderId; userId: string | null; customerId: string | null; paymentRef: string | null }
  | { type: 'payment.failed'; eventId: string; providerId: ProviderId; userId: string | null; customerId: string | null; occurredAt?: number }
  | { type: 'ignored'; eventId: string }

export function resolveEntitlement(row: { status: string; plan: string; currentPeriodEnd: number | null; lifetime?: boolean; paymentFailedAt?: number | null; provider?: string } | null): Entitlement {
  const provider = (typeof row?.provider === 'string' ? row.provider : null) as ProviderId | null
  if (!row) return { plan: 'free', status: 'none', isActive: false, currentPeriodEnd: null, lifetime: false, paymentFailed: false, provider }
  // 终身买断没有续费扣款概念，永不显示"扣款失败"。
  //
  // 档位保留购买时的值：买断可以是 `pro` 也可以是 `enterprise`。以前这里写死
  // `'pro'`，企业档买断者在任何一次读 entitlement 后都会掉到 pro（额度、功能
  // 门禁、账户页徽标跟着一起降），而买断是不可逆的——这是静默的降级。
  if (row.lifetime) {
    const known = asPlan(row.plan)
    const lifetimePlan: Plan = known && isAtLeastTier(known, 'pro') ? known : 'pro'
    return { plan: lifetimePlan, status: 'active', isActive: true, currentPeriodEnd: null, lifetime: true, paymentFailed: false, provider }
  }
  // `canceling` 仍然算有效:期末生效型厂商(Creem 的 scheduled_cancel、Dodo 的
  // cancel_at_next_billing_date)表示「已付费周期结束前仍然可用」。把它排除在有效状态外,
  // 会让一个刚点了取消的用户在周期结束前立刻失去已付费的权益。
  const isActive = ENTITLING_STATUSES.has(row.status)
  const known = asPlan(row.plan)
  const plan: Plan = isActive && known && isAtLeastTier(known, 'pro') ? known : 'free'
  return { plan, status: row.status, isActive, currentPeriodEnd: row.currentPeriodEnd, lifetime: false, paymentFailed: row.paymentFailedAt != null, provider }
}

/**
 * Statuses that still grant paid access.
 *
 * `canceling` is in here on purpose: it means "cancellation requested, access
 * runs to the end of the period already paid for". Excluding it would strip a
 * paying customer's access the instant they clicked cancel.
 *
 * Exported as an ordered list as well as a set: `applyDomainEvent` needs the ids
 * as SQL bind parameters to claim a transition atomically (see
 * `claimSubscriptionTransition`), and the two must never drift.
 */
export const ENTITLING_STATUS_LIST = ['active', 'trialing', 'canceling'] as const
const ENTITLING_STATUSES = new Set<string>(ENTITLING_STATUS_LIST)

/** True when the row grants active paid access at the Pro tier or above. */
export function isActivePro(row: { status: string; plan: string; lifetime?: boolean }): boolean {
  return !!row.lifetime
    || (asPlan(row.plan) != null && isAtLeastTier(row.plan as Plan, 'pro')
      && ENTITLING_STATUSES.has(row.status))
}

/**
 * Effective paid access: a paid plan, or the admin role (admins outrank the
 * paywall). Use this for FEATURE gates; keep billing UI (plan badge, manage/
 * upgrade buttons) on `ent.plan` so it stays truthful — an admin without a
 * subscription has Pro access but no subscription to manage.
 */
export function hasProAccess(role: string | null | undefined, ent: Entitlement): boolean {
  return ent.plan !== 'free' || role === 'admin'
}

export type BillingTransition =
  | { kind: 'activated'; userId: string; via: 'subscription' | 'lifetime' }
  /** 已付费用户换到更高档位（pro → enterprise）。不是激活边，但额度要补差。 */
  | { kind: 'upgraded'; userId: string; from: Plan; to: Plan }
  | { kind: 'deactivated'; userId: string; reason: 'canceled' | 'refunded' | 'past_due' }
  | { kind: 'payment_failed'; userId: string }
