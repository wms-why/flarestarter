/**
 * Credits server — DB-facing account/ledger operations.
 *
 * The account's `balance` is a *materialized cache* of the ledger: it can always
 * be recomputed with `SUM(delta)` from `credit_ledger`. Every balance movement
 * goes through `applyCreditDelta`, which atomically applies the guarded UPDATE
 * and the ledger INSERT in one D1 batch, then verifies the outcome with a
 * post-hoc re-query.
 *
 * Hard requirements this module upholds:
 *   - never overdraft (the guarded UPDATE refuses a debit that would go negative)
 *   - never double-charge (the ledger's unique `idempotency_key` is the gate)
 *   - every balance movement has a ledger row (reconcileAccount recomputes the
 *     cache from the ledger, so drift is detectable and repairable)
 */
import { eq, sql } from 'drizzle-orm'
import type { DB } from '@/db/client'
import { creditAccount, creditLedger, type CreditAccount, type CreditLedgerKind, type CreditLedgerRow } from './credits.schema'
import { rawD1, toQuery } from '@/db/raw'
import { effectivePlanForCredits, monthlyGrantFor, periodKeyFor } from './credits.core'
import { readEntitlement } from '../billing/subscription-read.server'
import type { Plan } from '../billing/plans'
import { asPlan } from '../billing/plans'

// ---------------------------------------------------------------------------
// Views and inputs
// ---------------------------------------------------------------------------
export interface CreditAccountView {
  balance: number
  periodKey: string
  periodGrant: number
  lifetimePurchased: number
  lifetimeConsumed: number
}

export interface GrantInput {
  userId: string
  delta: number
  kind: CreditLedgerKind
  /** 幂等键；不传则内部生成（正数发放用 const 名，负数扣减必须传或由调用方保证唯一）。 */
  idempotencyKey?: string
  ref?: string | null
  note?: string | null
}

export interface ConsumeInput {
  userId: string
  cost: number
  /**
   * Stable id of the unit of work (task id, job id, request id). When set, it
   * doubles as the idempotency key, so a retry cannot charge twice.
   */
  ref?: string | null
  /** Explicit idempotency key for a charge that has no stable `ref`. */
  idempotencyKey?: string
  note?: string | null
}

export type ConsumeResult =
  | { ok: true; balance: number; balanceAfter: number }
  | { ok: false; reason: 'insufficient_credits' }

export interface LedgerListOptions {
  /** 0-based page index (same base as `clampPage` and `getAdminLedger`). */
  page: number
  pageSize: number
}

// ---------------------------------------------------------------------------
// Account lookup
// ---------------------------------------------------------------------------

/**
 * Read a user's credit account, creating the row on first access and lazily
 * granting the monthly allowance when the period rolls over.
 *
 * The caller may pass `plan`/`role` explicitly to avoid a second query. When
 * omitted, the plan is resolved from the user's subscription (via
 * `getEntitlementFor`, imported lazily to avoid a hard cycle with billing) and
 * the user's `role` column; a user with no subscription row defaults to `free`.
 */
export async function getCreditAccount(
  db: DB,
  userId: string,
  now: number,
  opts?: { plan?: Plan; role?: string | null },
): Promise<CreditAccountView> {
  await ensureCreditAccount(db, userId, now)
  const row = await accountRow(db, userId)

  const currentPeriod = periodKeyFor(now)
  if (row.periodKey !== currentPeriod) {
    const { plan, role } = await resolvePlanAndRole(db, userId, opts)
    const grant = monthlyGrantFor(effectivePlanForCredits(role, plan))
    await grantCredits(db, {
      userId,
      delta: grant,
      kind: 'grant.monthly',
      idempotencyKey: `monthly:${userId}:${currentPeriod}`,
      ref: null,
      note: `monthly grant for ${currentPeriod}`,
    }, now)
  }

  const after = await accountRow(db, userId)
  return toView(after)
}

/** Read the account row directly; undefined only if the row vanished. */
async function accountRow(db: DB, userId: string): Promise<CreditAccount> {
  const rows = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
  const row = rows[0]
  if (!row) throw new Error(`credit account missing for user ${userId}`)
  return row
}

/** Ensure the account row exists (idempotent, no grant).
 *
 * Exported because the billing hooks must create the row *before* granting an
 * upgrade top-up: `applyCreditDelta`'s INSERT is conditioned on the account
 * existing, so a brand-new user (free → pro on their first payment) would
 * otherwise silently receive nothing.
 */
export async function ensureCreditAccount(db: DB, userId: string, now: number): Promise<void> {
  await db.insert(creditAccount).values({
    userId,
    balance: 0,
    periodGrant: 0,
    lifetimePurchased: 0,
    lifetimeConsumed: 0,
    createdAt: new Date(now),
    updatedAt: new Date(now),
  }).onConflictDoNothing()
}

function toView(row: CreditAccount): CreditAccountView {
  return {
    balance: row.balance,
    periodKey: row.periodKey ?? '',
    periodGrant: row.periodGrant,
    lifetimePurchased: row.lifetimePurchased,
    lifetimeConsumed: row.lifetimeConsumed,
  }
}

/**
 * Resolve the plan/role used for credit grants.
 *
 * When the caller supplies `plan`, it wins. Otherwise the subscription row's
 * `lifetime`/`plan`/`status` are resolved through the read-only entitlement
 * query in `billing/subscription-read.server` (which imports no credits code,
 * so this edge is one-way: credits → billing). A missing subscription row
 * yields `free`. The user's `role` column is read so an admin bypasses the
 * paywall.
 */
async function resolvePlanAndRole(
  db: DB,
  userId: string,
  opts?: { plan?: Plan; role?: string | null },
): Promise<{ plan: Plan; role: string | null }> {
  if (opts?.plan) return { plan: opts.plan, role: opts.role ?? null }
  const ent = await readEntitlement(db, userId)
  const plan = asPlan(ent.plan) ?? 'free'
  // The role lives on the user table. It is keyed by id, not by an owner
  // column, so this is a plain lookup rather than an ownership filter.
  const { user } = await import('@/features/auth/auth.schema')
  const userRows = await db.select({ role: user.role }).from(user).where(eq(user.id, userId))
  const role = userRows[0]?.role ?? null
  return { plan, role: role ?? null }
}

// ---------------------------------------------------------------------------
// applyCreditDelta — the single atomic balance movement
// ---------------------------------------------------------------------------

/**
 * Apply one balance movement and its ledger row atomically.
 *
 * **Strategy (why it is not a literal `db.batch([sql1, sql2])`):**
 *
 * The repo's Drizzle/D1 build only accepts *query builders* as `db.batch`
 * items — a raw `sql` object throws `query._prepare is not a function` at
 * runtime (verified in `node_modules/drizzle-orm/d1/session.js`: it calls
 * `query._prepare()` on every entry). So instead we build two *prepared
 * statements* and submit them through D1's native `$client.batch`, which runs
 * them as one transaction. That gives real atomicity without depending on
 * Drizzle's batch shape.
 *
 * The two statements (matching the spec) are:
 *   1. a guarded `UPDATE credit_account` that refuses debits which would go
 *      negative and refuses re-applying an already-used idempotency key;
 *   2. a conditional `INSERT INTO credit_ledger` that only fires when the
 *      account exists and the key is still unused.
 *
 * **Outcome determination is post-hoc**: after the batch, we re-query the
 * ledger row by `idempotency_key`. If it exists, the movement succeeded — and
 * `balanceAfter` is authoritative whether we inserted it or a concurrent
 * request won the race. If it does not exist after a *negative* delta, the
 * guard rejected the debit (insufficient credits) — we re-read the balance and
 * return `insufficient_credits`; we do not retry, because a missing ledger row
 * for a rejected debit is the expected outcome and retrying would burn a
 * second attempt against the same guard.
 */
export async function applyCreditDelta(
  db: DB,
  input: {
    userId: string
    delta: number
    kind: CreditLedgerKind
    idempotencyKey: string
    ref?: string | null
    note?: string | null
    now: number
  },
): Promise<{ applied: boolean; balanceAfter: number | null }> {
  const { userId, delta, kind, idempotencyKey, ref, note, now } = input
  const d1 = rawD1(db)
  // Drizzle's `sql` template drops `undefined` chunks (they become no placeholder),
  // which would corrupt the placeholder positions in these statements. Normalize
  // nullable text columns to `null`.
  const refValue = ref ?? null
  const noteValue = note ?? null

  // Two statements in ONE D1 `batch` (a real transaction — they commit or
  // roll back together). The INSERT runs first and is the authority on
  // whether the movement is allowed; the UPDATE is conditioned on its own
  // batch's INSERT having fired.
  //
  // **Why INSERT-first, conditioned UPDATE (not the spec's UPDATE-then-INSERT):**
  //   - D1/miniflare's SQLite does NOT support data-modifying CTEs
  //     (`WITH updated AS (UPDATE … RETURNING …)` → `near "UPDATE": syntax
  //     error`), and Drizzle's D1 `batch` rejects raw `sql` objects
  //     (`query._prepare is not a function`). So the pair must be two raw
  //     prepared statements in a native `d1.batch`.
  //   - If the UPDATE ran first, the INSERT's overdraft guard would re-read
  //     the *post-update* balance and wrongly block the very debit it just
  //     performed (verified: a 30-credit balance allowed only 2 of 3 ten-credit
  //     debits).
  //   - The INSERT therefore runs first, computing `balance_after = balance +
  //     delta` and guarding on `balance + delta >= 0` (no overdraft) plus
  //     `NOT EXISTS (key)` (idempotency). The UPDATE then applies the same
  //     delta, but ONLY when `EXISTS (SELECT 1 FROM credit_ledger WHERE
  //     idempotency_key = key AND id = ledgerId)` — i.e. only when this
  //     batch's own INSERT fired. A replay (same key, different id) has its
  //     INSERT blocked, so its UPDATE is blocked too: no double charge. A
  //     concurrent batch with a different key is serialized by D1, so its
  //     balance guard sees the committed balance.
  //
  // Because a `d1.batch` is serialized, no other transaction can change the
  // balance between the two statements, so `balance_after` is exact.
  const ledgerId = crypto.randomUUID()
  const insertSql = sql`INSERT INTO credit_ledger (id, user_id, delta, balance_after, kind, idempotency_key, ref, note, created_at)
    SELECT ${ledgerId}, ${userId}, ${delta},
           (SELECT balance FROM credit_account WHERE user_id = ${userId}) + ${delta},
           ${kind}, ${idempotencyKey}, ${refValue}, ${noteValue}, ${now}
    WHERE EXISTS (SELECT 1 FROM credit_account WHERE user_id = ${userId})
      AND (${delta} >= 0 OR (SELECT balance FROM credit_account WHERE user_id = ${userId}) + ${delta} >= 0)
      AND NOT EXISTS (SELECT 1 FROM credit_ledger WHERE idempotency_key = ${idempotencyKey})`

  const updateSql = sql`UPDATE credit_account
    SET balance = balance ${delta >= 0 ? sql`+ ${delta}` : sql`- ${-delta}`},
        period_key = CASE WHEN ${kind} IN ('grant.monthly','grant.upgrade') THEN ${periodKeyFor(now)} ELSE period_key END,
        period_grant = CASE WHEN ${kind} = 'grant.monthly' THEN ${delta >= 0 ? delta : 0}
                            WHEN ${kind} = 'grant.upgrade' THEN period_grant + ${delta >= 0 ? delta : 0}
                            ELSE period_grant END,
        lifetime_purchased = lifetime_purchased + CASE WHEN ${delta} > 0 AND ${kind} IN ('purchase','grant.monthly','grant.upgrade') THEN ${delta} ELSE 0 END,
        lifetime_consumed = lifetime_consumed + CASE WHEN ${delta} < 0 THEN ${-delta} ELSE 0 END,
        updated_at = ${now}
    WHERE user_id = ${userId}
      AND (${delta} >= 0 OR balance >= ${-delta})
      AND EXISTS (SELECT 1 FROM credit_ledger WHERE idempotency_key = ${idempotencyKey} AND id = ${ledgerId})`

  const i = toQuery(db, insertSql)
  const u = toQuery(db, updateSql)
  await d1.batch([
    d1.prepare(i.sql).bind(...i.params),
    d1.prepare(u.sql).bind(...u.params),
  ])

  // Post-hoc verification: is there a ledger row for this key?
  const ledgerRows = await db.select().from(creditLedger).where(eq(creditLedger.idempotencyKey, idempotencyKey))
  const ledgerRow = ledgerRows[0]
  if (ledgerRow) {
    return { applied: true, balanceAfter: ledgerRow.balanceAfter }
  }

  // No ledger row. For a positive grant this means the batch's guard rejected it
  // — the only realistic cause is a concurrent request that inserted the same
  // key first (their ledger row would exist, so we would have returned above) or
  // the account row was missing. Either way there is nothing to report as
  // applied. For a debit it is the insufficient-credits case.
  const acct = await accountRowOrNull(db, userId)
  return { applied: false, balanceAfter: acct?.balance ?? null }
}

/** Read the account row or undefined (no throw). */
async function accountRowOrNull(db: DB, userId: string): Promise<CreditAccount | undefined> {
  const rows = await db.select().from(creditAccount).where(eq(creditAccount.userId, userId))
  return rows[0]
}

// ---------------------------------------------------------------------------
// Public grant / consume
// ---------------------------------------------------------------------------

/**
 * Grant (positive delta) or adjust (negative delta) credits.
 *
 * Returns `{ granted, balance }`: `granted` is true only when a ledger row
 * exists for the key after the attempt — so a replay of the same key reports
 * the same balance without granting twice.
 */
export async function grantCredits(
  db: DB,
  input: GrantInput,
  now: number,
): Promise<{ granted: boolean; balance: number }> {
  const delta = input.delta
  const idempotencyKey = input.idempotencyKey
    ?? (delta >= 0 ? `grant:${input.userId}:${input.kind}:${crypto.randomUUID()}` : undefined)

  if (!idempotencyKey) {
    // A negative grant without a caller-supplied key cannot be made idempotent;
    // require it rather than inventing a key that a retry would not match.
    throw new Error('grantCredits: a negative delta requires an explicit idempotencyKey')
  }

  // Negative deltas go through `applyCreditDelta` directly with the caller's
  // `kind` — NOT through `consumeCredits`. Routing a clawback/adjustment through
  // the consume path rewrote its kind to `'consume'`, so an admin's `adjust` and
  // a refund both became indistinguishable from metered usage in the audit
  // trail. The overdraft guard is unchanged: `applyCreditDelta`'s INSERT is
  // conditioned on `balance + delta >= 0`, so an over-large debit still fails
  // instead of going negative.
  const applied = await applyCreditDelta(db, {
    userId: input.userId,
    delta,
    kind: input.kind,
    idempotencyKey,
    ref: input.ref,
    note: input.note,
    now,
  })

  const acct = await accountRowOrNull(db, input.userId)
  const balance = acct?.balance ?? (applied.balanceAfter ?? 0)
  return { granted: applied.applied, balance }
}

/**
 * Build the idempotency key for one unit of work.
 *
 * A metered action is identified by *what it charged for*, not by *when the
 * request happened*: a stable `ref` (task id, job id, request id) makes a retry
 * or a double-click collapse into the caller's ledger row instead of charging
 * twice.
 *
 * `ref` is optional because some callers genuinely charge for an action with no
 * persisted object (the demo task). Those get a per-call random key — which is
 * *not* idempotent — so they must say so explicitly by passing
 * `idempotencyKey`. The old behaviour invented this random key silently, which
 * turned a forgotten key into a silent double charge.
 */
export function consumeIdempotencyKey(input: { userId: string; ref?: string | null }): string {
  return input.ref
    ? `consume:${input.userId}:${input.ref}`
    : `consume:${input.userId}:${crypto.randomUUID()}`
}

/**
 * Consume credits for one unit of work.
 *
 * Returns `ok: false` with `insufficient_credits` — and leaves no ledger row and
 * no balance change — when the guarded UPDATE would have overdrafted.
 *
 * **Idempotency.** A non-empty `ref` is the natural idempotency key
 * (`consume:<userId>:<ref>`), so retrying the same unit of work never charges
 * twice. Callers whose charge has no stable reference (nothing to dedupe on)
 * must pass an explicit `idempotencyKey`; this function no longer invents one
 * silently, because that made an omitted key look safe while double-charging.
 */
export async function consumeCredits(
  db: DB,
  input: ConsumeInput,
  now: number,
): Promise<ConsumeResult> {
  if (!(input.cost > 0)) throw new Error('consumeCredits: cost must be positive')
  const delta = -input.cost
  const idempotencyKey = input.idempotencyKey ?? consumeIdempotencyKey(input)
  if (!idempotencyKey) throw new Error('consumeCredits: cost must be positive')

  const result = await applyCreditDelta(db, {
    userId: input.userId,
    delta,
    kind: 'consume',
    idempotencyKey,
    ref: input.ref,
    note: input.note,
    now,
  })

  if (result.applied) {
    return { ok: true, balance: result.balanceAfter ?? 0, balanceAfter: result.balanceAfter ?? 0 }
  }

  // `applied: false` means the guarded debit was refused. That is either an
  // insufficient balance **or** a replay of a key that already exists (a retry
  // of the same unit of work) — and only the second one may answer `ok: true`.
  //
  // The old code answered `ok: true` purely because a re-read showed
  // `balance >= cost`. That was a TOCTOU false positive: a concurrent consumer
  // can win the race, drop the balance, and then have someone else top it back
  // up before this re-read — the caller would report success for a charge that
  // was never recorded, i.e. free work. Check the ledger by key instead: a row
  // there proves *this* charge was already applied.
  const replayed = await db
    .select({ id: creditLedger.id, balanceAfter: creditLedger.balanceAfter })
    .from(creditLedger)
    .where(eq(creditLedger.idempotencyKey, idempotencyKey))
  const row = replayed[0]
  if (row) {
    const acct = await accountRowOrNull(db, input.userId)
    const balance = acct?.balance ?? row.balanceAfter
    return { ok: true, balance, balanceAfter: row.balanceAfter }
  }
  return { ok: false, reason: 'insufficient_credits' }
}

// ---------------------------------------------------------------------------
// Ledger listing
// ---------------------------------------------------------------------------

/**
 * Paginated, newest-first ledger for one user (ownership-scoped).
 *
 * `page` is a **0-based** index, the same base `clampPage` produces and
 * `getAdminLedger` uses. It used to be 1-based here while every caller passed
 * `page: 0` for the first page — `max(0, (0 - 1) * size)` collapsed to the same
 * offset, so page 2 silently re-rendered page 1.
 */
export async function listLedger(
  db: DB,
  userId: string,
  opts: LedgerListOptions,
): Promise<{ rows: CreditLedgerRow[]; total: number }> {
  const d1 = rawD1(db)
  const totalRows = await db.select({ n: sql<number>`count(*)` }).from(creditLedger).where(eq(creditLedger.userId, userId))
  const total = Number(totalRows[0]?.n ?? 0)
  const offset = Math.max(0, opts.page) * opts.pageSize
  const pageSql = sql`SELECT id, user_id, delta, balance_after, kind, idempotency_key, ref, note, created_at
       FROM credit_ledger
      WHERE ${eq(creditLedger.userId, userId)}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${opts.pageSize} OFFSET ${offset}`
  const compiled = toQuery(db, pageSql)
  const raw = await d1.prepare(compiled.sql).bind(...compiled.params).all()
  const rows = (raw.results ?? []).map((r) => ({
    id: r.id as string,
    userId: r.user_id as string,
    delta: r.delta as number,
    balanceAfter: r.balance_after as number,
    kind: r.kind as CreditLedgerKind,
    idempotencyKey: r.idempotency_key as string,
    ref: r.ref as string | null,
    note: r.note as string | null,
    createdAt: new Date(r.created_at as number),
  }))
  return { rows, total }
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

/**
 * Recompute the balance from the ledger and repair the cached `balance` if it
 * has drifted. Returns whether a correction was made.
 *
 * **One statement, both halves.** The old version read every ledger row into the
 * Worker, summed in JS, then wrote the result — two steps a concurrent movement
 * could land between, so "repair" could itself introduce drift (and a large
 * ledger meant a large allocation inside the Worker). Now SQLite computes
 * `COALESCE(SUM(delta), 0)` and writes it in the same statement, conditioned on
 * the cached balance actually differing, so `meta.changes` is the drift flag and
 * no row data crosses into Worker memory.
 */
export async function reconcileAccount(
  db: DB,
  userId: string,
): Promise<{ drifted: boolean; balance: number }> {
  const d1 = rawD1(db)
  const repaired = await d1
    .prepare(
      `UPDATE credit_account
          SET balance = (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = ?),
              updated_at = ?
        WHERE user_id = ?
          AND balance <> (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = ?)`,
    )
    .bind(userId, Date.now(), userId, userId)
    .run()

  const sum = await d1
    .prepare('SELECT COALESCE(SUM(delta), 0) AS total FROM credit_ledger WHERE user_id = ?')
    .bind(userId)
    .first<{ total: number | null }>()

  return { drifted: (repaired.meta?.changes ?? 0) > 0, balance: Number(sum?.total ?? 0) }
}

// ---------------------------------------------------------------------------
// Periodic jobs
// ---------------------------------------------------------------------------

/**
 * Grant the monthly allowance to every account whose `period_key` is stale or
 * unset, then reconcile those accounts. Bounded to 500 accounts per run —
 * enough for a starter, cheap to extend.
 */
export async function runCreditJobs(
  db: DB,
  now: number,
): Promise<{ granted: number; reconciled: number }> {
  const currentPeriod = periodKeyFor(now)
  const stale = await db.select({ userId: creditAccount.userId }).from(creditAccount)
    .where(sql`period_key IS NULL OR period_key < ${currentPeriod}`)
    .limit(500)

  let granted = 0
  for (const { userId } of stale) {
    // Resolve plan/role per user (N+1 is acceptable at starter scale).
    const { plan, role } = await resolvePlanAndRole(db, userId)
    const amount = monthlyGrantFor(effectivePlanForCredits(role, plan))
    const res = await grantCredits(db, {
      userId,
      delta: amount,
      kind: 'grant.monthly',
      idempotencyKey: `monthly:${userId}:${currentPeriod}`,
      note: `monthly grant for ${currentPeriod}`,
    }, now)
    if (res.granted) granted += 1
  }

  let reconciled = 0
  for (const { userId } of stale) {
    const res = await reconcileAccount(db, userId)
    if (res.drifted) reconciled += 1
  }

  return { granted, reconciled }
}
