/**
 * The `RUST_CORE_ENABLED` switch — the Rust slice's view of the shared flag
 * registry (`src/lib/features.ts`).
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
 *   - **Entry points** — every server fn that reaches the core carries
 *     `requireFeature('rust')` *after* `adminMiddleware`, so a non-admin still
 *     gets a 404 and never learns the feature exists.
 *
 * **This flag is admin-only.** Its value is not a UI nicety: it tells the reader
 * that this deployment runs a long-lived process behind a tunnel. It therefore
 * lives in `AdminFlags`, is absent from the boot payload for anonymous visitors,
 * and no route may read it from `PublicFlags`.
 *
 * Degrading gracefully is the repo rule for optional integrations (email,
 * billing providers, Turnstile): unset keys mean "off", not "broken".
 *
 * Takes env as a parameter instead of importing `@/lib/env`, so this module
 * stays pure and node-testable.
 */
import {
  assertFeatureEnabled,
  isFeatureEnabled,
  type FeatureEnv,
} from '@/lib/features'

/** The env slice this switch reads. */
export type RustCoreEnv = FeatureEnv

/** Whether the Rust core surfaces are on. Anything but an explicit truthy is off. */
export function isRustEnabled(e: RustCoreEnv): boolean {
  return isFeatureEnabled('rust', e)
}

/**
 * Throw unless the Rust core is on — the second gate of every core-facing server
 * fn, after the admin gate.
 *
 * Hiding the page is not a boundary: a server fn is a network endpoint. With the
 * switch off it would still sign and send a request to a host the operator
 * removed — burning tunnel attempts, and leaking job/object metadata to a process
 * that should not exist on this deployment.
 */
export function assertRustEnabled(e: RustCoreEnv): void {
  assertFeatureEnabled('rust', e)
}
