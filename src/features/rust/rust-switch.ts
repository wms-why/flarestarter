/**
 * The `RUST_CORE_ENABLED` switch: whether this deployment talks to the Rust
 * core at all.
 *
 * The template ships **without** the Rust stack wired up, because a clone that
 * never runs a VPS should not fail a health check, show a dead admin page, or
 * silently retry a tunnel that does not exist. So the switch is opt-in
 * (`RUST_CORE_ENABLED=true`) and, exactly like `CREDITS_ENABLED`, it gates both
 * sides of the feature:
 *
 *   - **Visibility** — the `/admin/rust` route 404s when off, and the nav item
 *     is hidden. Nothing renders a "core: unreachable" banner for a feature the
 *     operator never installed.
 *   - **Entry points** — every server fn that reaches the core calls
 *     {@link assertRustEnabled} first (after the admin gate, so a non-admin
 *     still gets a 404 and never learns the feature exists).
 *
 * Degrading gracefully is the repo rule for optional integrations (email,
 * Stripe, Turnstile): unset keys mean "off", not "broken". The Rust core is the
 * same shape — it is opt-in infrastructure, not a dependency.
 *
 * Takes env as a parameter instead of importing `@/lib/env`, so this module
 * stays pure and node-testable. Client components must read the flag from a
 * route loader; `@/lib/env` pulls in `cloudflare:workers`.
 */
import { parseBoolSwitch } from '@/lib/bool-switch'

export interface RustCoreEnv {
  /** Operator switch. Unset/blank = OFF. `true`/`1`/`on`/`yes` = ON. */
  RUST_CORE_ENABLED?: string
}

/** Whether the Rust core surfaces are on. Anything but an explicit truthy is off. */
export function isRustEnabled(e: RustCoreEnv): boolean {
  return parseBoolSwitch(e.RUST_CORE_ENABLED) === true
}

/**
 * Throw unless the Rust core is on — the first statement of every core-facing
 * server fn, after the admin gate.
 *
 * Hiding the page is not a boundary: a server fn is a network endpoint. With
 * the switch off it would still sign and send a request to a host the operator
 * removed — burning tunnel attempts, and leaking job/object metadata to a
 * process that should not exist on this deployment.
 */
export function assertRustEnabled(e: RustCoreEnv): void {
  if (!isRustEnabled(e)) throw new Error('The Rust core is not enabled on this deployment.')
}
