/**
 * How this Worker reaches the Rust core — the one place that decides.
 *
 * Production uses the **Workers VPC binding** (`vpc_networks` in
 * `wrangler.jsonc`): the binding is a `Fetcher` that routes the request through
 * the Cloudflare Tunnel that `cloudflared` on the VPS keeps open. Nothing about
 * the origin is published: no DNS record on a public zone, no ingress rule, no
 * open port. The URL passed to `fetch()` exists only to name the internal host
 * (`http://flarestarter-core.internal:8080`) — with a VPC *network* binding the
 * host is resolved inside the private network, so `flarestarter-core.internal`
 * is an `/etc/hosts` entry on the VPS, nothing more.
 *
 * Local development has no tunnel, so the same code path falls back to a plain
 * `fetch()` against `RUST_CORE_BASE_URL` (`http://127.0.0.1:8080`, where you ran
 * `pnpm dev:core`). Same base URL variable, same signing, same paths — the only
 * difference is who owns the TCP connection.
 *
 * The binding is looked up lazily and structurally (not as `env.RUST_CORE`)
 * because it is optional: `wrangler.jsonc` ships it commented out, so the
 * generated `Env` type must not be trusted to have it, and an undeclared
 * binding must degrade to the fetch path rather than throw.
 */
import { RustCoreError } from './errors'

/** The subset of `Fetcher` this code uses — the same shape for VPC and plain fetch. */
export interface RustFetcher {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
}

export interface RustTransport {
  /**
   * `binding` — Workers VPC binding (production, origin never public).
   * `fetch`   — plain `fetch()` (local dev, or a self-hosted caller).
   */
  kind: 'binding' | 'fetch'
  /** Origin + optional mount path, without a trailing slash. */
  baseUrl: string
  fetcher: RustFetcher
}

/** Env keys this module reads. Passed in, never imported, so it stays pure. */
export interface RustTransportEnv {
  RUST_CORE_BASE_URL?: string
  /** Not declared in `Env` (the binding is opt-in), so read structurally. */
  RUST_CORE?: unknown
}

/**
 * Resolve the transport, or throw `rust_core_not_configured`.
 *
 * Precedence is binding-first: if the operator configured a VPC binding, going
 * out over the public internet instead would bypass the intent, so a missing
 * base URL next to a binding is an error rather than a silent fallback.
 */
export function resolveRustTransport(env: RustTransportEnv): RustTransport {
  const binding = asFetcher(env.RUST_CORE)
  const rawBase = env.RUST_CORE_BASE_URL?.trim() ?? ''

  if (!rawBase) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_BASE_URL is empty: set it to the internal host from the tunnel ' +
        '(e.g. http://flarestarter-core.internal:8080) or, locally, http://127.0.0.1:8080.',
    )
  }

  const baseUrl = normalizeBaseUrl(rawBase)
  return binding
    ? { kind: 'binding', baseUrl, fetcher: binding }
    : { kind: 'fetch', baseUrl, fetcher: globalThis as unknown as RustFetcher }
}

/**
 * Validate and trim a base URL.
 *
 * A trailing slash would double up against a path that already starts with `/`,
 * and a reverse-proxy mount path (`https://host/core`) has to survive, so the
 * path is kept — only the trailing slashes are dropped.
 */
export function normalizeBaseUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new RustCoreError(
      'rust_core_not_configured',
      `RUST_CORE_BASE_URL is not a valid URL: ${raw}`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RustCoreError(
      'rust_core_not_configured',
      `RUST_CORE_BASE_URL must be http(s), got ${parsed.protocol}`,
    )
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
}

/** Structural check: a binding is anything with a callable `fetch`. */
function asFetcher(value: unknown): RustFetcher | undefined {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  const candidate = value as { fetch?: unknown }
  if (typeof candidate.fetch !== 'function') return undefined
  // Bind so `this` stays the binding; `Fetcher.fetch` is not free-standing.
  return {
    fetch: (input, init) =>
      (candidate.fetch as RustFetcher['fetch']).call(value, input, init),
  }
}
