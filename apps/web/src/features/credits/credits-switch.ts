/**
 * The `CREDITS_ENABLED` switch — the credits slice's view of the shared flag
 * registry (`src/lib/features.ts`).
 *
 * The credits slice is a *vertical* feature — it ships its own tables, server
 * functions, routes, nav entries, i18n keys and admin screen. A starter that
 * only wants subscriptions should be able to turn the whole thing off without
 * deleting files or forking the app, so every user-visible surface asks this
 * module first:
 *
 *   - the `/app/credits` and `/admin/credits` routes (404 when off),
 *   - the "Credits" nav item in the app shell and the admin group,
 *   - the quick-action card on the app dashboard,
 *   - the credits section on the account page,
 *   - the credits stat cards on the admin dashboard,
 *   - **every credits server fn** (via the `requireFeature('credits')`
 *     middleware in `src/server/middleware.ts`).
 *
 * Hiding a surface is necessary but not sufficient: a server fn is reachable
 * directly, so each one carries the gate itself. That rule is enforced by an AST
 * gate in `src/architecture.node.test.ts` and recorded in AGENTS.md.
 *
 * **Default is OFF.** The switch is opt-in (`CREDITS_ENABLED=true`), matching the
 * repo rule that an unset integration degrades to off rather than surprising a
 * clone with a feature it never asked for.
 *
 * The data layer is deliberately *not* gated by this. Webhooks and the cron
 * backfill still run: if credits were ever granted while the switch was on,
 * turning it off must not strand ledger rows (a refund still has to claw back).
 * The switch governs what a human sees, not whether the books balance.
 *
 * These helpers take env as a parameter instead of importing `@/lib/env`, so the
 * module stays pure and node-testable. Client components read the flag from the
 * root route's `publicFlags` (it is a *public* flag — see `src/lib/features.ts`).
 */
import {
  assertFeatureEnabled,
  isFeatureEnabled,
  type FeatureEnv,
} from '@/lib/features'

/** The env slice this switch reads. Kept as a named interface for call sites
 *  that build a narrow fake env in tests. */
export type CreditsEnv = FeatureEnv

/** Whether the credits UI is on. Unrecognised values count as off. */
export function isCreditsEnabled(e: CreditsEnv): boolean {
  return isFeatureEnabled('credits', e)
}

/**
 * Throw unless the credits UI is on — the guard behind every credits server fn.
 *
 * **Why hiding is not enough.** A server fn is a network endpoint: hiding a
 * section only stops the *rendered* button. A hand-crafted POST or a client that
 * still holds a stale bundle can call `getCredits` / the admin ledger reads with
 * the switch off, creating `credit_account` rows (and handing out ledger data)
 * for a feature the operator deliberately removed.
 *
 * Server fns reach this through `requireFeature('credits')`, which maps the throw
 * to a 404; direct callers (tests, scripts) get the plain message.
 */
export function assertCreditsEnabled(e: CreditsEnv): void {
  assertFeatureEnabled('credits', e)
}

// NOTE: this module deliberately does NOT export a helper that reads `@/lib/env`
// itself — `credits-switch` is imported by client components, and `@/lib/env`
// pulls in `cloudflare:workers`, which cannot be bundled for the browser.
