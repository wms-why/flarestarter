/**
 * Credits server fns — the only bridge between the credits UI and the
 * `credits.server` core.
 *
 * Each handler is a separate module from the route file for the same reason as
 * `billing.serverfn.ts`: a route file compiles into both the client and server
 * bundles, and importing the core/registry would drag server-only code (env,
 * vendor SDKs, `cloudflare:workers`) into the browser. `createServerFn(...)`
 * keeps the handler body server-only.
 *
 * Every fn declares `.middleware([requireFeature('credits'), authMiddleware])`
 * (see `src/server/middleware.ts`): the routes already 404 when the switch is off,
 * but a server fn is a network endpoint, so the gate lives here too; the auth
 * middleware supplies `context.user` and owns the locale-preserving login
 * redirect. `src/architecture.node.test.ts` enforces the feature gate — a new
 * credits fn without it fails the build.
 *
 * The switch is *public* (`PublicFlags.creditsEnabled` in the root boot payload),
 * so a route may read it from route context instead of asking the server.
 *
 * Env + `createDb` are imported lazily inside each handler so the module stays
 * importable from tests and the client's type-only surface.
 */
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { clampPage, clampPageSize } from '@/features/admin/params'
import { user } from '@/features/auth/auth.schema'
import type { BillingEnv } from '@/features/billing/providers/registry'
import type { ProviderId } from '@/features/billing/providers/catalog'
import { localizePath, normalizeLocale } from '@/features/i18n/locale'
import { authMiddleware, requireFeature } from '@/server/middleware'
// Type-only imports are erased at compile time; they never reach the client bundle.
import type { CreditAccountView } from './credits.server'
import type { CreditLedgerRow } from './credits.schema'
import type { CreditPack } from './credit-packs'

export interface CreditsOverview {
  account: CreditAccountView
  ledger: { rows: CreditLedgerRow[]; total: number }
  packs: CreditPack[]
  providers: ProviderId[]
  packProviderErrors: { packId: string; errors: string[] }[]
}

/** Locale is optional on every input (older clients omit it) but validated. */
const localeSchema = z.string().max(35).optional()

export const getCredits = createServerFn({ method: 'GET' })
  .middleware([requireFeature('credits'), authMiddleware])
  .validator(
    z.object({
      page: z.number().optional(),
      pageSize: z.number().optional(),
      locale: localeSchema,
    }),
  )
  .handler(async ({ data, context }): Promise<CreditsOverview> => {
    const page = clampPage(data.page)
    const pageSize = clampPageSize(data.pageSize)
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { getCreditAccount, listLedger } = await import('./credits.server')
    const { getEntitlementFor } = await import('@/features/billing/billing.server')
    const { creditPacks } = await import('./credit-packs')
    const { resolveCreditPack } = await import('./credit-pack-resolution')
    const { effectivePlanForCredits } = await import('./credits.core')
    const {
      parseEnabledProviders,
      listAvailableProviders,
    } = await import('@/features/billing/providers/registry')
    const { PROVIDER_IDS } = await import('@/features/billing/providers/catalog')

    const u = context.user

    const db = createDb(env.DB)
    const ent = await getEntitlementFor(db, u.id)
    // `getEntitlementFor` returns the billing plan; the credits grant tier for
    // admins is enterprise, so resolve it through `effectivePlanForCredits`.
    const plan = effectivePlanForCredits(u.role, ent.plan)

    // Read the role straight off the user row: `getEntitlementFor` only answers
    // the subscription question, and `readUser` may serve a cookie-cached role.
    const roleRows = await db.select({ role: user.role }).from(user).where(eq(user.id, u.id))
    const role = roleRows[0]?.role ?? u.role ?? null

    const now = Date.now()
    const account = await getCreditAccount(db, u.id, now, { plan, role })
    const ledger = await listLedger(db, u.id, { page, pageSize })

    const billingEnv = env as unknown as BillingEnv
    const available = new Set(listAvailableProviders(billingEnv).map((p) => p.id))
    const enabled = new Set<ProviderId>(parseEnabledProviders(billingEnv.BILLING_PROVIDERS))

    // A provider is offered when it is live (switch + secrets) AND at least one
    // pack has a configured product id that resolves for it.
    const providers: ProviderId[] = []
    for (const id of PROVIDER_IDS) {
      if (!available.has(id)) continue
      const sellsAny = creditPacks.some((pack) => {
        const productId = pack.productIds[id]
        return !!productId && resolveCreditPack(billingEnv, pack, id).ok
      })
      if (sellsAny) providers.push(id)
    }

    // Per-pack errors are operator-actionable and only surface for providers
    // the operator explicitly enabled but that cannot sell this pack.
    const packProviderErrors: { packId: string; errors: string[] }[] = []
    for (const pack of creditPacks) {
      const errors: string[] = []
      for (const id of PROVIDER_IDS) {
        if (!enabled.has(id)) continue
        const productId = pack.productIds[id]
        if (!productId) continue
        const resolved = resolveCreditPack(billingEnv, pack, id)
        if (!resolved.ok) errors.push(resolved.reason)
      }
      if (errors.length > 0) packProviderErrors.push({ packId: pack.id, errors })
    }

    return {
      account,
      ledger,
      packs: creditPacks.map((pack) => ({ ...pack })),
      providers,
      packProviderErrors,
    }
  })

/**
 * The metered demo task: consumes a fixed cost from the caller's account.
 *
 * The demo has no persisted object to dedupe on, so it passes an explicit
 * `idempotencyKey` — one per click. That is the deliberate "charge every time"
 * case; a real metered feature keys on its task id (`ref`) instead so retries
 * are free. See `consumeCredits` for the rule.
 *
 * Returns `{ ok: false, reason: 'insufficient_credits' }` rather than throwing
 * so the page can render a specific inline message instead of a generic error.
 *
 * The input is only a locale (for the login redirect), and it is optional: a
 * click on an expired session must land on the same-language login page.
 */
export const consumeDemoCredits = createServerFn({ method: 'POST' })
  .middleware([requireFeature('credits'), authMiddleware])
  .validator(z.object({ locale: localeSchema }).optional())
  .handler(
    async ({ context }): Promise<{ ok: true; balance: number } | { ok: false; reason: 'insufficient_credits' }> => {
      const { env } = await import('@/lib/env')
      const { createDb } = await import('@/db/client')
      const { consumeCredits } = await import('./credits.server')
      const { DEMO_TASK_COST } = await import('./credits.core')

      const u = context.user

      const res = await consumeCredits(
        createDb(env.DB),
        {
          userId: u.id,
          cost: DEMO_TASK_COST,
          ref: null,
          // One click = one charge, no dedupe target.
          idempotencyKey: `consume:${u.id}:demo:${crypto.randomUUID()}`,
          note: 'demo task',
        },
        Date.now(),
      )
      if (res.ok) return { ok: true, balance: res.balanceAfter }
      return { ok: false, reason: 'insufficient_credits' }
    },
  )

/**
 * Begin a hosted checkout for one credit pack through one provider.
 *
 * Mirrors `startCheckout`: `resolveCreditPack` is the single authority on
 * "can this vendor sell this pack", and the verdict the page rendered is the
 * verdict here — a hand-crafted POST cannot buy through a provider that is
 * switched off, unconfigured, or not selling the pack.
 */
export const startCreditPurchase = createServerFn({ method: 'POST' })
  .middleware([requireFeature('credits'), authMiddleware])
  // `packId` / `provider` are looked up in the catalog below, but they must be
  // *strings* first: previously the passthrough validator let an object reach
  // `packById` and threw a TypeError instead of a clean rejection.
  .validator(
    z.object({
      packId: z.string().min(1).max(200),
      provider: z.string().min(1).max(50),
      locale: localeSchema,
    }),
  )
  .handler(async ({ data, context }): Promise<{ url: string }> => {
    const { env } = await import('@/lib/env')
    const { createDb } = await import('@/db/client')
    const { packById } = await import('./credit-packs')
    const { resolveCreditPack } = await import('./credit-pack-resolution')
    const { getBillingProvider } = await import('@/features/billing/providers/registry')
    const { isProviderId } = await import('@/features/billing/providers/catalog')
    // Slice B's credit-checkout entry point (added alongside the credit webhooks).
    const { startCreditCheckout } = await import('@/features/billing/billing.server')

    const u = context.user
    const locale = normalizeLocale(data.locale)

    const pack = packById(data.packId)
    if (!pack) throw new Error(`Unknown credit pack: ${data.packId}`)
    if (!isProviderId(data.provider)) throw new Error(`Unknown payment provider: ${data.provider}`)

    const billingEnv = env as unknown as BillingEnv
    const resolved = resolveCreditPack(billingEnv, pack, data.provider)
    if (!resolved.ok) throw new Error(resolved.reason)

    const base = new URL(env.BETTER_AUTH_URL).origin
    const successUrl = `${base}${localizePath(locale, '/app/credits')}?purchase=success`
    const cancelUrl = `${base}${localizePath(locale, '/app/credits')}?purchase=cancel`

    return startCreditCheckout(
      createDb(env.DB),
      getBillingProvider(billingEnv, data.provider),
      u,
      pack.id,
      successUrl,
      cancelUrl,
    )
  })
