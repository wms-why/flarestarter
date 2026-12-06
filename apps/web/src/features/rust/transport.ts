/**
 * How this Worker reaches the Rust core — the one place that decides.
 *
 * Three modes, all speaking the same signed protocol, differing only in who
 * owns the TCP connection:
 *
 * - **`binding`** — the Workers VPC binding (`vpc_networks` in
 *   `wrangler.jsonc`). The binding is a `Fetcher` that routes the request
 *   through the Cloudflare Tunnel that `cloudflared` on the VPS keeps open.
 *   Nothing about the origin is published: no DNS record on a public zone, no
 *   ingress rule, no open port, no Access policy. The URL passed to `fetch()`
 *   only names the internal host (`http://flarestarter-core.internal:8080`) —
 *   with a VPC *network* binding the host is resolved inside the private
 *   network, so that name is an `/etc/hosts` entry on the VPS, nothing more.
 * - **`http`** — a plain `fetch()` to a URL that already reaches the core: the
 *   tunnel's own hostname behind Cloudflare Access (paired with a service
 *   token, see {@link RustTransport.accessHeaders}), a LAN address, or
 *   `http://127.0.0.1:8080` during `pnpm dev:core`. The signature does not
 *   change, because it never covered the transport.
 * - **`auto`** (default) — binding when one is bound, `http` otherwise. That is
 *   what lets one `wrangler.jsonc` work locally and on the VPS without a
 *   second switch, and what makes removing the binding a safe rollback.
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

/** `RUST_CORE_TRANSPORT`, defaulted to `auto` when blank. */
export type RustTransportMode = 'auto' | 'binding' | 'http'

export interface RustTransport {
  /**
   * `binding` — Workers VPC binding (private, origin never public).
   * `fetch`   — plain `fetch()` (tunnel hostname + Access, LAN, or localhost).
   */
  kind: 'binding' | 'fetch'
  /** Which mode the operator asked for; `auto` resolves to one of the above. */
  mode: RustTransportMode
  /** Origin + optional mount path, without a trailing slash. */
  baseUrl: string
  fetcher: RustFetcher
  /**
   * Cloudflare Access service-token headers, for `http` mode in front of a
   * tunnel. Empty when no token is configured.
   *
   * These travel *outside* the signature on purpose: Access consumes them at
   * the edge, so the core never sees them and they must not be part of the
   * canonical string — a Worker-side token rotation would otherwise invalidate
   * every signature.
   */
  accessHeaders: Record<string, string>
}

/** Env keys this module reads. Passed in, never imported, so it stays pure. */
export interface RustTransportEnv {
  RUST_CORE_BASE_URL?: string
  RUST_CORE_TRANSPORT?: string
  RUST_CORE_ACCESS_CLIENT_ID?: string
  RUST_CORE_ACCESS_CLIENT_SECRET?: string
  /** Not declared in `Env` (the binding is opt-in), so read structurally. */
  RUST_CORE?: unknown
}

/**
 * Resolve the transport, or throw `rust_core_not_configured`.
 *
 * `binding` is honoured strictly: if the operator asked for the private path
 * and the binding is missing, falling back to the public internet would mirror
 * exactly the mistake they were avoiding, so it is an error instead.
 */
export function resolveRustTransport(env: RustTransportEnv): RustTransport {
  const mode = parseMode(env.RUST_CORE_TRANSPORT)
  const binding = asFetcher(env.RUST_CORE)
  const rawBase = env.RUST_CORE_BASE_URL?.trim() ?? ''

  if (!rawBase) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_BASE_URL is empty: set it to the internal host from the tunnel ' +
        '(e.g. http://flarestarter-core.internal:8080) or, locally, http://127.0.0.1:8080.',
    )
  }

  if (mode === 'binding' && !binding) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_TRANSPORT=binding but no RUST_CORE binding is declared: add the ' +
        '"vpc_networks" block to wrangler.jsonc (and to the named environment you ' +
        'deploy), or set RUST_CORE_TRANSPORT=http to use RUST_CORE_BASE_URL directly.',
    )
  }

  const baseUrl = normalizeBaseUrl(rawBase)
  const useBinding = mode === 'binding' || (mode === 'auto' && !!binding)

  return useBinding
    ? { kind: 'binding', mode, baseUrl, fetcher: binding as RustFetcher, accessHeaders: {} }
    : {
        kind: 'fetch',
        mode,
        baseUrl,
        fetcher: globalThis as unknown as RustFetcher,
        accessHeaders: accessHeadersOf(env),
      }
}

/**
 * Read the mode, rejecting a typo rather than guessing.
 *
 * A silently ignored `RUST_CORE_TRANSPORT=bindng` would land on `auto`, which
 * on a host *with* a binding looks identical — until the binding goes missing
 * and the requests quietly leave over the public path instead of failing.
 */
function parseMode(raw: string | undefined): RustTransportMode {
  const value = raw?.trim().toLowerCase() ?? ''
  if (!value) return 'auto'
  if (value === 'auto' || value === 'binding' || value === 'http') return value
  throw new RustCoreError(
    'rust_core_not_configured',
    `RUST_CORE_TRANSPORT must be auto, binding or http (got "${raw}")`,
  )
}

/**
 * Access service-token headers, or none.
 *
 * Half a token is a configuration error rather than a silent single header:
 * Access would answer 302-to-login, which the client reports as an unreachable
 * core and hides the actual cause.
 */
function accessHeadersOf(env: RustTransportEnv): Record<string, string> {
  const id = env.RUST_CORE_ACCESS_CLIENT_ID?.trim() ?? ''
  const secret = env.RUST_CORE_ACCESS_CLIENT_SECRET?.trim() ?? ''
  if (!id && !secret) return {}
  if (!id || !secret) {
    throw new RustCoreError(
      'rust_core_not_configured',
      'RUST_CORE_ACCESS_CLIENT_ID and RUST_CORE_ACCESS_CLIENT_SECRET must be set together ' +
        '(Access service tokens), or both left empty.',
    )
  }
  return { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret }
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
