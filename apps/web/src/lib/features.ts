/**
 * The runtime feature-flag registry — one table, one reader, two audiences.
 *
 * Before this module each switch carried its own copy of "read the env var, parse
 * the boolean, default to off" (`features/credits/credits-switch.ts`,
 * `features/rust/rust-switch.ts`). Two copies of a *security* default is one copy
 * too many: a fix in one and a typo in the other is how a disabled feature
 * quietly comes back on. Here there is exactly one definition per flag, plus the
 * one function that reads it.
 *
 * **Visibility is part of the flag, not of the call site.** `credits` is a
 * *public* flag: any page may render it, and the value is safe to ship to an
 * anonymous visitor. `rust` is *admin* only: its very existence is information
 * (the deployment runs a Rust core behind a tunnel), so it must never reach a
 * response that a non-admin can read. Splitting the registry in two — and
 * returning only `PublicFlags` from the boot payload — makes that leak a type
 * error rather than a review note.
 *
 * This module is deliberately **pure**: it imports nothing but
 * `./bool-switch`. It cannot import `@/lib/env` (which re-exports
 * `cloudflare:workers`) because client components and node tests read flags
 * through it, and it cannot import `src/features/**` because `lib` is the base
 * layer (`src/architecture.node.test.ts` enforces both). Callers pass the
 * already-read env in.
 */
import { parseBoolSwitch } from './bool-switch'

/** Who is allowed to see that the flag exists. */
export type FeatureVisibility = 'public' | 'admin'

export interface FeatureFlagDefinition {
  /** The env var (Cloudflare var or secret) that carries the switch. */
  readonly envKey: string
  /** Used when the var is unset, blank, or not a recognised boolean spelling. */
  readonly defaultEnabled: boolean
  /** `public` may be rendered anywhere; `admin` only inside an admin-gated payload. */
  readonly visibility: FeatureVisibility
}

/**
 * The registry. Adding a flag here is the *only* way to add a switch: the
 * `FeatureFlagId` union, the `PublicFlags` / `AdminFlags` shapes and the tests
 * all derive from this object.
 *
 * Both flags default to OFF. An optional integration that is unset must degrade
 * to "not installed" — not to "installed but broken" (see AGENTS.md).
 */
export const FEATURE_FLAGS = {
  credits: { envKey: 'CREDITS_ENABLED', defaultEnabled: false, visibility: 'public' },
  rust: { envKey: 'RUST_CORE_ENABLED', defaultEnabled: false, visibility: 'admin' },
} as const satisfies Record<string, FeatureFlagDefinition>

export type FeatureFlagId = keyof typeof FEATURE_FLAGS

/** Every flag id, for exhaustive iteration (tests, dashboards, debug output). */
export const featureFlagIds: readonly FeatureFlagId[] = Object.keys(
  FEATURE_FLAGS,
) as FeatureFlagId[]

/**
 * The only env shape a flag needs. Deliberately `object` rather than an index
 * signature: the Worker's generated `Env` is an interface, and interfaces do not
 * satisfy index-signature types in TypeScript. Reading is funnelled through
 * {@link readSwitch}, which accepts only strings — a non-string binding is
 * treated as unset, which is the safe direction.
 */
export type FeatureEnv = object

/** Flag ids whose visibility is exactly `V`. */
type FlagIdsFor<V extends FeatureVisibility> = {
  [K in FeatureFlagId]: (typeof FEATURE_FLAGS)[K]['visibility'] extends V ? K : never
}[FeatureFlagId]

/**
 * The public flag set, as it crosses the server-fn boundary: `credits` →
 * `creditsEnabled`. The name is spelled out so a client reads
 * `publicFlags.creditsEnabled` instead of `flags.credits` and nobody has to
 * remember which ids are safe to expose.
 */
export type PublicFlags = {
  [K in FlagIdsFor<'public'> as `${K}Enabled`]: boolean
}

/** The admin-only flag set. Never returned to an anonymous visitor. */
export type AdminFlags = {
  [K in FlagIdsFor<'admin'> as `${K}Enabled`]: boolean
}

/** `credits` → `creditsEnabled`, the key used in the resolved flag objects. */
function flagKey(flag: FeatureFlagId): string {
  return `${flag}Enabled`
}

/**
 * Read one env key as a switch value, ignoring anything that is not a string.
 *
 * `env` is the Worker's generated `Env` interface in production and an object
 * literal in tests; neither is indexable by a variable key at the type level, so
 * the cast is the single place that sees the raw binding.
 */
function readSwitch(e: FeatureEnv, envKey: string): string | undefined {
  const value = (e as Record<string, unknown>)[envKey]
  return typeof value === 'string' ? value : undefined
}

/**
 * Read one switch.
 *
 * `null` from `parseBoolSwitch` covers both "unset" and "not a boolean" — the
 * boot validator rejects the latter (`lib/env-validate.ts`), and treating a typo
 * as the default keeps the failure in the safe direction: features are hidden,
 * never half-shown.
 */
export function isFeatureEnabled(flag: FeatureFlagId, e: FeatureEnv): boolean {
  const def = FEATURE_FLAGS[flag]
  const parsed = parseBoolSwitch(readSwitch(e, def.envKey))
  return parsed === null ? def.defaultEnabled : parsed
}

function resolveFlags<V extends FeatureVisibility>(visibility: V, e: FeatureEnv): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const flag of featureFlagIds) {
    if (FEATURE_FLAGS[flag].visibility !== visibility) continue
    out[flagKey(flag)] = isFeatureEnabled(flag, e)
  }
  return out
}

/**
 * The flags any visitor may see. This is the only flag set that may travel in a
 * page boot payload.
 */
export function resolvePublicFlags(e: FeatureEnv): PublicFlags {
  return resolveFlags('public', e) as PublicFlags
}

/**
 * The flags only a verified admin may see.
 *
 * **Do not** put this in a boot payload. `src/server/preferences.ts` returns it
 * only after the caller's session has been checked against `ADMIN_EMAILS`; every
 * other caller must be on an admin-gated path already.
 */
export function resolveAdminFlags(e: FeatureEnv): AdminFlags {
  return resolveFlags('admin', e) as AdminFlags
}

/**
 * Throw unless `flag` is on.
 *
 * Used by the server-fn guards (`assertCreditsEnabled` / `assertRustEnabled`, the
 * direct-call shape: tests, scripts) and available to any handler that wants to
 * fail fast. The server-fn gate itself is `requireFeature()` in
 * `src/server/middleware.ts`, which turns "off" into a route 404. Hiding a
 * surface is not a boundary: a server fn is a network endpoint, so each one
 * re-checks the switch itself.
 *
 * The message names the env var — that string reaches an operator reading logs,
 * and "the deployment says CREDITS_ENABLED is off" is the whole diagnosis.
 */
export function assertFeatureEnabled(flag: FeatureFlagId, e: FeatureEnv): void {
  if (!isFeatureEnabled(flag, e)) {
    throw new Error(`${FEATURE_FLAGS[flag].envKey} is not enabled on this deployment.`)
  }
}
