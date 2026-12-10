import { test, expect } from 'vitest'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { creditLedger } from '@/features/credits/credits.schema'
import { scopeFromUser, ownedBy, withOwner } from '@/db/scope'

test('scopeFromUser 构造归属上下文', () => {
  expect(scopeFromUser('user-1')).toEqual({ ownerId: 'user-1' })
})

test('ownedBy 生成按归属列过滤的条件', () => {
  const scope = scopeFromUser('user-1')
  const dialect = new SQLiteSyncDialect()
  const query = dialect.sqlToQuery(ownedBy(creditLedger, scope))
  expect(query.sql).toBe('"credit_ledger"."user_id" = ?')
  expect(query.params).toEqual(['user-1'])
})

test('withOwner 向插入值注入归属列', () => {
  const scope = scopeFromUser('user-1')
  const values = withOwner(scope, { id: 'n1', delta: 5, kind: 'adjust' })
  expect(values.userId).toBe('user-1')
  expect(values.delta).toBe(5)
})

test('withOwner overwrites any pre-existing userId in values', () => {
  const scope = scopeFromUser('user-correct')
  const values = withOwner(scope, { id: 'n1', userId: 'user-injected', delta: 1 })
  expect(values.userId).toBe('user-correct')
})
