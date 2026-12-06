/**
 * Ledger kind → i18n label.
 *
 * Deliberately its own module rather than part of `credits.core.ts`: that module is
 * reachable from every billing surface (`classifyPurchase`, `resolveCreditPack`,
 * `monthlyGrantFor`), and `i18n.routes.node.test.ts` derives each route's required copy
 * slices from the i18n keys in its import graph. Keeping the key table next to the pure
 * purchase logic made the pricing / checkout / feedback pages look like they render
 * credits copy. Only the two surfaces that actually show a ledger import this.
 *
 * Still pure (no env, no React, no DB) so it stays node-testable.
 */
import type { CreditLedgerKindName } from './credits.core'
import type { NoParamKey } from '@/features/i18n/keys'

/** i18n key for a ledger kind — `credits.kindConsume` etc. */
const LEDGER_KIND_I18N: Record<CreditLedgerKindName, NoParamKey> = {
  'grant.monthly': 'credits.kindMonthly',
  'grant.upgrade': 'credits.kindUpgrade',
  purchase: 'credits.kindPurchase',
  consume: 'credits.kindConsume',
  refund: 'credits.kindRefund',
  adjust: 'credits.kindAdjust',
}

/**
 * Translate a ledger kind for display.
 *
 * `t` is passed in rather than imported so this stays pure and node-testable (the table
 * component and the admin console share this one mapping). An unrecognised kind — a row
 * written by a newer deploy, or a hand-written test fixture — falls back to
 * `credits.kindOther` instead of leaking the raw DB string into the UI.
 *
 * `t` takes a `NoParamKey`, not a `TranslationKey`: the call site is
 * `t(ledgerKindLabel(row.kind, t))`, which cannot supply placeholder params, so the
 * mapping must be provably param-free. Typing it as `TranslationKey` would quietly accept
 * a key with `{amount}` in it and render the placeholder on screen.
 */
export function ledgerKindLabel(kind: string, t: (key: NoParamKey) => string): string {
  const key = LEDGER_KIND_I18N[kind as CreditLedgerKindName]
  return t(key ?? 'credits.kindOther')
}
