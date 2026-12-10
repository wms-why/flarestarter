/**
 * The billing provider roster — one list, one type, one guard.
 *
 * This is the **only** place the set of vendor ids is spelled out. Everything
 * that needs it imports it from here:
 *
 *   - `features/billing/providers/catalog.ts` (display names, logos, env gates),
 *   - `features/credits/credit-packs.ts` (which vendor sells which pack),
 *   - `lib/env-validate.ts` (`BILLING_PROVIDERS` typo detection at boot).
 *
 * Why `lib` instead of the feature that owns billing: `env-validate` and the
 * credits pack table both need the roster, and `lib → features` is the wrong
 * direction — env validation is a pure, node-testable module that must not drag
 * `cloudflare:workers` (or a vendor SDK) in behind it. A second copy of the
 * list is how a vendor ends up accepted at boot but missing from the pack
 * table, so the shared constant lives at the bottom of the stack.
 *
 * Pure data, zero imports: safe for the client bundle.
 */
export const PROVIDER_IDS = ['stripe', 'waffo', 'creem', 'paypal', 'dodo'] as const

export type ProviderId = (typeof PROVIDER_IDS)[number]

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value)
}
