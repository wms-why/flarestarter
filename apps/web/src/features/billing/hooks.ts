/** Edit this file to attach your own post-billing-event callbacks. */
import { eq } from 'drizzle-orm'
import type { DB } from '@/db/client'
import { user } from '@/features/auth/auth.schema'
import { createLogger } from '@/lib/logger'
import { reportError } from '@/server/error-reporting'
import { subscription } from './billing.schema'
import { asPlan, isAtLeastTier, type Plan } from './plans'
import type { BillingTransition } from './entitlement'

const log = createLogger('billing:hooks')

export interface BillingHookContext {
  db: DB
  userId: string
  email: string
}

/** Edit this file to attach your own post-billing-event callbacks. */
export interface BillingHooks {
  onProActivated?(ctx: BillingHookContext, via: 'subscription' | 'lifetime'): Promise<void>
  onProDeactivated?(ctx: BillingHookContext, reason: 'canceled' | 'refunded' | 'past_due'): Promise<void>
  /** 续费扣款失败（invoice.payment_failed）。重试邮件交给 Stripe；这里多用于站内/Slack 提醒等副作用。 */
  onPaymentFailed?(ctx: BillingHookContext): Promise<void>
  /**
   * 已付费用户换了更高档位（pro → enterprise）。
   *
   * 与 `onProActivated` 分开：升级不该再发一封"欢迎成为 Pro"的邮件，但那个月
   * 的额度补差必须照发——否则月中升级的企业用户整个月只有 pro 的额度。
   */
  onPlanUpgraded?(ctx: BillingHookContext, from: Plan, to: Plan): Promise<void>
}

// ── Default hooks (example) ──────────────────────────────────────────────
// Replace/extend these with your own side effects. They run best-effort after
// the entitlement is committed; a failure here never fails the Stripe webhook.
export const billingHooks: BillingHooks = {
  async onProActivated(ctx) {
    // Example: send a confirmation email (dev: captured to console; prod: Flowmails).
    // 已知限制：webhook 无请求上下文可协商语言，而 user 表未持久化 locale 偏好，只能
    // 固定 'en'（zh 用户也收英文确认邮件）。要修：给 user 表加 locale 列（注册/切换语言
    // 时落库），此处改读 ctx 用户的存量偏好。
    //
    // **邮件是独立故障域。** 它曾经和下面的额度补发串在一个 try 里：Flowmails 抖一下，
    // 客户的升级额度就永远不补了（而且只有一条日志）。邮件失败只上报，不阻断。
    try {
      const { env } = await import('@/lib/env')
      const { sendEmail } = await import('@/features/email/email.server')
      const base = new URL(env.BETTER_AUTH_URL).origin
      await sendEmail({ to: ctx.email, locale: 'en', template: 'pro-activated', data: { url: `${base}/app` } })
    } catch (error) {
      reportError('billing.hooks.email', error, { userId: ctx.userId, template: 'pro-activated' })
    }

    await grantUpgradeCredits(ctx)
  },

  async onPlanUpgraded(ctx) {
    await grantUpgradeCredits(ctx)
  },
  // async onProDeactivated(ctx, reason) {
  //   // Example: revoke provisioned resources, send a "your Pro ended" email, etc.
  // },
  // async onPaymentFailed(ctx) {
  //   // Example: ping Slack, or send an extra nudge. Stripe already emails the
  //   // customer + retries; the in-app banner is driven by entitlement.paymentFailed.
  // },
}

/**
 * Top the current UTC month's allowance up to the user's (new) tier.
 *
 * Two cases, and they must stay distinct:
 *
 *   - **No allowance issued yet this period** (brand-new user, or the lazy path
 *     has not run): issue the *monthly* grant for the current tier with the same
 *     idempotency key the lazy path uses. Granting an "upgrade delta" here would
 *     double-count, because `getCreditAccount` would then add this tier's full
 *     allowance on top when it lazily grants the period.
 *   - **Allowance already issued**: add only the difference to the new tier
 *     (`upgradeDeltaFor`), which `applyCreditDelta` records by *adding* to
 *     `period_grant` for `grant.upgrade`. A free → pro → enterprise
 *     double-upgrade in one month therefore ends at exactly 20 000, never 30 000.
 */
async function grantUpgradeCredits(ctx: BillingHookContext): Promise<void> {
  // Best-effort: a credit-grant failure must never fail the billing webhook.
  try {
    const { ensureCreditAccount, grantCredits } = await import('@/features/credits/credits.server')
    const { creditAccount } = await import('@/features/credits/credits.schema')
    const { monthlyGrantFor, periodKeyFor, upgradeDeltaFor } = await import('@/features/credits/credits.core')

    // A brand-new user (free → pro on their first payment) has no
    // `credit_account` row yet, and `applyCreditDelta`'s INSERT requires one —
    // so without this the top-up was silently dropped for exactly the users the
    // hook exists for.
    const now = Date.now()
    await ensureCreditAccount(ctx.db, ctx.userId, now)

    // `ctx.userId` is a free user's id (no subscription row), so read the plan
    // straight off the subscription row rather than `getCreditAccount`, which
    // would lazy-grant the new tier first and make the delta zero.
    const rows = await ctx.db
      .select({ plan: subscription.plan, lifetime: subscription.lifetime })
      .from(subscription)
      .where(eq(subscription.userId, ctx.userId))
    const row = rows[0]
    const known = asPlan(row?.plan ?? 'free')
    // A lifetime row keeps the tier it was bought at (pro or enterprise); a
    // subscription row reports its plan. Hardcoding 'pro' would cap an
    // enterprise upgrade at the pro allowance.
    const plan: Plan = row?.lifetime
      ? (known && isAtLeastTier(known, 'pro') ? known : 'pro')
      : (known ?? 'free')

    // `getCreditAccount` lazily grants the monthly allowance, which would both
    // double-count and record a `grant.monthly` row instead of `grant.upgrade`.
    // Read the period grant directly instead.
    const accountRows = await ctx.db
      .select({ periodGrant: creditAccount.periodGrant, periodKey: creditAccount.periodKey })
      .from(creditAccount)
      .where(eq(creditAccount.userId, ctx.userId))
    const account = accountRows[0]
    const currentPeriod = periodKeyFor(now)

    if (!account || account.periodKey !== currentPeriod) {
      // Nothing granted for this period yet: issue the monthly allowance now,
      // under the lazy path's idempotency key (`monthly:<user>:<period>`), so
      // whichever runs first wins and the other becomes a no-op.
      const grant = monthlyGrantFor(plan)
      if (grant > 0) {
        await grantCredits(ctx.db, {
          userId: ctx.userId,
          delta: grant,
          kind: 'grant.monthly',
          idempotencyKey: `monthly:${ctx.userId}:${currentPeriod}`,
          ref: null,
          note: `monthly grant for ${currentPeriod}`,
        }, now)
      }
      return
    }

    const grant = upgradeDeltaFor(account.periodGrant, plan)
    if (grant > 0) {
      await grantCredits(ctx.db, {
        userId: ctx.userId,
        delta: grant,
        kind: 'grant.upgrade',
        idempotencyKey: `upgrade:${ctx.userId}:${account.periodKey}:${plan}`,
        ref: null,
        note: `plan upgraded to ${plan}`,
      }, now)
    }
  } catch (e) {
    log.error('credit upgrade grant failed', { error: e, userId: ctx.userId })
  }
}

async function getUserEmail(db: DB, userId: string): Promise<string | null> {
  const rows = await db.select({ email: user.email }).from(user).where(eq(user.id, userId))
  return rows[0]?.email ?? null
}

/** Resolve the user's email and dispatch the matching hook. Best-effort: never throws. */
export async function runBillingHooks(db: DB, t: BillingTransition, hooks: BillingHooks = billingHooks): Promise<void> {
  try {
    const email = await getUserEmail(db, t.userId)
    if (!email) return
    const ctx: BillingHookContext = { db, userId: t.userId, email }
    if (t.kind === 'activated') await hooks.onProActivated?.(ctx, t.via)
    else if (t.kind === 'upgraded') await hooks.onPlanUpgraded?.(ctx, t.from, t.to)
    else if (t.kind === 'deactivated') await hooks.onProDeactivated?.(ctx, t.reason)
    else await hooks.onPaymentFailed?.(ctx)
  } catch (e) {
    log.error('runBillingHooks failed', { error: e, userId: t.userId, kind: t.kind })
  }
}
