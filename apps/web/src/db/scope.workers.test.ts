import { test, expect, beforeAll } from 'vitest'
import { env } from 'cloudflare:test'
import { createDb } from '@/db/client'
import { creditLedger } from '@/features/credits/credits.schema'
import { scopeFromUser, ownedBy, withOwner } from '@/db/scope'

beforeAll(async () => {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS credit_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta INTEGER NOT NULL, balance_after INTEGER NOT NULL, kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, ref TEXT, note TEXT, created_at INTEGER NOT NULL)",
  ).run()
})

test('B 读不到 A 的数据（归属缝隔离）', async () => {
  const db = createDb(env.DB)
  const a = scopeFromUser('user-a')
  const b = scopeFromUser('user-b')

  await db.insert(creditLedger).values(
    withOwner(a, {
      id: 'a-ledger-1',
      delta: 10,
      balanceAfter: 10,
      kind: 'adjust',
      idempotencyKey: 'scope-test:a-ledger-1',
      createdAt: new Date(),
    }),
  )

  const seenByA = await db.select().from(creditLedger).where(ownedBy(creditLedger, a))
  const seenByB = await db.select().from(creditLedger).where(ownedBy(creditLedger, b))

  expect(seenByA.map((n) => n.id)).toContain('a-ledger-1')
  expect(seenByB).toHaveLength(0)
})
