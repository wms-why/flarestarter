import { test, expect } from 'vitest'
import { resolveEntitlement, isActivePro, hasProAccess } from '@/features/billing/entitlement'

test('无订阅行 → free', () => {
  expect(resolveEntitlement(null)).toEqual({ plan: 'free', status: 'none', isActive: false, currentPeriodEnd: null, lifetime: false, paymentFailed: false, provider: null })
})
test('active pro → Pro', () => {
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: 123, lifetime: false })).toEqual({ plan: 'pro', status: 'active', isActive: true, currentPeriodEnd: 123, lifetime: false, paymentFailed: false, provider: null })
})
test('past_due → 降回 free 门控', () => {
  const e = resolveEntitlement({ status: 'past_due', plan: 'pro', currentPeriodEnd: 123 })
  expect(e.isActive).toBe(false); expect(e.plan).toBe('free')
})

test('lifetime 行 → 永久 Pro（currentPeriodEnd=null, isActive）', () => {
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: null, lifetime: true })).toEqual({ plan: 'pro', status: 'active', isActive: true, currentPeriodEnd: null, lifetime: true, paymentFailed: false, provider: null })
})
test('lifetime 优先于 status：即使 status=canceled 仍 Pro', () => {
  const e = resolveEntitlement({ status: 'canceled', plan: 'free', currentPeriodEnd: null, lifetime: true })
  expect(e.plan).toBe('pro')
  expect(e.isActive).toBe(true)
  expect(e.lifetime).toBe(true)
})

test('lifetime 保留购买时的档位：enterprise 买断不会掉回 pro', () => {
  // 曾经写死 'pro'：一次读 entitlement 就把企业档买断者降成 pro（额度、功能门禁、
  // 账户页徐标跟着降），而买断不可逆——静默降级比报错更糟。
  const e = resolveEntitlement({ status: 'active', plan: 'enterprise', currentPeriodEnd: null, lifetime: true })
  expect(e.plan).toBe('enterprise')
  expect(e.lifetime).toBe(true)
  // 未知/丢失的档位仍回退到 pro（旧数据里 lifetime 行的 plan 可能没写）。
  expect(resolveEntitlement({ status: 'active', plan: 'weird', currentPeriodEnd: null, lifetime: true }).plan).toBe('pro')
  expect(resolveEntitlement({ status: 'active', plan: 'free', currentPeriodEnd: null, lifetime: true }).plan).toBe('pro')
})

test('hasProAccess：pro 计划或 admin 角色放行，普通 free 用户不放行', () => {
  const free = resolveEntitlement(null)
  const pro = resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: 123, lifetime: false })
  expect(hasProAccess('user', pro)).toBe(true)
  expect(hasProAccess('admin', free)).toBe(true) // role 给能力
  expect(hasProAccess('user', free)).toBe(false)
  expect(hasProAccess(null, free)).toBe(false)
  expect(hasProAccess(undefined, free)).toBe(false)
})

test('trialing pro → isActive true / pro gating', () => {
  const e = resolveEntitlement({ status: 'trialing', plan: 'pro', currentPeriodEnd: 999 })
  expect(e.isActive).toBe(true)
  expect(e.plan).toBe('pro')
})

test('paymentFailed: paymentFailedAt 非空 → true', () => {
  expect(resolveEntitlement({ status: 'past_due', plan: 'pro', currentPeriodEnd: 123, paymentFailedAt: 1000 }).paymentFailed).toBe(true)
})
test('paymentFailed: paymentFailedAt 空 → false', () => {
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: 123 }).paymentFailed).toBe(false)
})
test('paymentFailed: lifetime 用户无续费概念 → 始终 false', () => {
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: null, lifetime: true, paymentFailedAt: 1000 }).paymentFailed).toBe(false)
})
test('paymentFailed: 无订阅行 → false', () => {
  expect(resolveEntitlement(null).paymentFailed).toBe(false)
})

test('isActivePro: lifetime row → true even if status canceled', () => {
  expect(isActivePro({ status: 'canceled', plan: 'free', lifetime: true })).toBe(true)
})
test('isActivePro: active pro → true', () => {
  expect(isActivePro({ status: 'active', plan: 'pro' })).toBe(true)
})
test('isActivePro: trialing pro → true', () => {
  expect(isActivePro({ status: 'trialing', plan: 'pro' })).toBe(true)
})
test('isActivePro: past_due pro → false', () => {
  expect(isActivePro({ status: 'past_due', plan: 'pro' })).toBe(false)
})
test('isActivePro: active free → false', () => {
  expect(isActivePro({ status: 'active', plan: 'free' })).toBe(false)
})

test('enterprise 行 → enterprise 门控（≥ pro）', () => {
  const e = resolveEntitlement({ status: 'active', plan: 'enterprise', currentPeriodEnd: 123 })
  expect(e.plan).toBe('enterprise')
  expect(e.isActive).toBe(true)
  expect(hasProAccess('user', e)).toBe(true)
})

test('resolveEntitlement: 未知 plan 值降级为 free 而不是放行', () => {
  const e = resolveEntitlement({ status: 'active', plan: 'platinum', currentPeriodEnd: 1 })
  expect(e.plan).toBe('free')
  expect(e.isActive).toBe(true)
})

test('resolveEntitlement: provider 随行透传（决定门户 vs 应用内取消）', () => {
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: 1, provider: 'paypal' }).provider).toBe('paypal')
  expect(resolveEntitlement({ status: 'active', plan: 'pro', currentPeriodEnd: 1 }).provider).toBeNull()
})

test('isActivePro: active enterprise → true（订单高于 pro）', () => {
  expect(isActivePro({ status: 'active', plan: 'enterprise' })).toBe(true)
})

// ── canceling ──────────────────────────────────────────────────────────────
// `canceling` means "cancellation requested, access runs to the end of the
// period already paid for". Treating it as inactive would strip a paying
// customer's access the instant they clicked cancel.
test('canceling keeps paid access (at-period-end vendors)', () => {
  const e = resolveEntitlement({ status: 'canceling', plan: 'pro', currentPeriodEnd: 123 })
  expect(e.plan).toBe('pro')
  expect(e.isActive).toBe(true)
  expect(e.status).toBe('canceling')
})

test('canceling enterprise keeps access too', () => {
  expect(resolveEntitlement({ status: 'canceling', plan: 'enterprise', currentPeriodEnd: 1 }).plan).toBe('enterprise')
})

test('isActivePro: canceling pro → true', () => {
  expect(isActivePro({ status: 'canceling', plan: 'pro' })).toBe(true)
})

test('canceled is NOT access — that is the terminal state', () => {
  const e = resolveEntitlement({ status: 'canceled', plan: 'pro', currentPeriodEnd: 123 })
  expect(e.plan).toBe('free')
  expect(e.isActive).toBe(false)
  expect(isActivePro({ status: 'canceled', plan: 'pro' })).toBe(false)
})
