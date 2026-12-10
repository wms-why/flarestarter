import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { user } from '@/features/auth/auth.schema'

/** 每个用户一行；余额是「用账本可重算」的物化缓存，永不为负（由 guarded UPDATE 保证）。 */
export const creditAccount = sqliteTable('credit_account', {
  userId: text('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  balance: integer('balance').notNull().default(0),
  /** 已发放额度的周期（UTC 日历月 'YYYY-MM'）；用于月度发放幂等与惰性补发判断。 */
  periodKey: text('period_key'),
  /** 该周期实际发放额（升级补差以此计算增量）。 */
  periodGrant: integer('period_grant').notNull().default(0),
  lifetimePurchased: integer('lifetime_purchased').notNull().default(0),
  lifetimeConsumed: integer('lifetime_consumed').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (t) => [
  // `runCreditJobs` scans for stale periods (`period_key IS NULL OR period_key < ?`).
  index('credit_account_period_key_idx').on(t.periodKey),
  // The admin console sorts/filters accounts by balance.
  index('credit_account_balance_idx').on(t.balance),
])

/**
 * 只追加的积分账本——退款、人工调账、用户申诉的审计事实源。
 *
 * **`user_id` 故意不是外键（没有 `ON DELETE CASCADE`）。** 账本是财务审计事实：
 * 用户删号之后，支付网关的退款 / chargeback 仍会以 `ref`（付款参考号）回来，
 * 那时必须还能查到「这笔钱当初入了多少、被谁花掉、还剩多少」。级联删除会把这些
 * 行和账号一起抹掉，退款无从对账。同理，带外键的删除还会让 `deleteUser` 变脆：
 * 任何一条账本行都会把删号变成外键约束错误。
 *
 * 代价是可能留下孤儿行——那是刻意的、可接受的代价（行本身就是审计对象）。
 * 账户缓存 `credit_account` 仍然级联删除：余额是派生物，删号即无意义；
 * 账本才是事实源，`reconcileAccount` 随时能从它重算。
 */
export const creditLedger = sqliteTable('credit_ledger', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  /** 正=发放/充值，负=消费/退款/调账。 */
  delta: integer('delta').notNull(),
  balanceAfter: integer('balance_after').notNull(),
  /** 'grant.monthly' | 'grant.upgrade' | 'purchase' | 'consume' | 'refund' | 'adjust' */
  kind: text('kind').notNull(),
  /** 幂等/并发闸门：唯一索引。同 key 只入账一次。 */
  idempotencyKey: text('idempotency_key').notNull().unique(),
  /** 支付参考号 / 任务 id / 操作管理员 id。 */
  ref: text('ref'),
  note: text('note'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (t) => [
  index('credit_ledger_user_created_idx').on(t.userId, t.createdAt),
  index('credit_ledger_ref_idx').on(t.ref),
  // `listLedger` orders by `created_at DESC` and `runCleanup`-style retention
  // jobs would scan it by age; a single-column index keeps both off a full scan.
  index('credit_ledger_created_at_idx').on(t.createdAt),
])

export type CreditAccount = typeof creditAccount.$inferSelect
export type CreditLedgerRow = typeof creditLedger.$inferSelect
export type CreditLedgerKind = 'grant.monthly' | 'grant.upgrade' | 'purchase' | 'consume' | 'refund' | 'adjust'
