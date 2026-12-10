# Rust sidecar

A Cargo workspace that is deliberately **outside** the pnpm workspace and outside
Cloudflare Workers: one long-lived process for the work a Worker should not do.

| Crate | What it is |
| --- | --- |
| [`flarestarter-core`](flarestarter-core/) | Turso-backed job queue + R2 object store behind an HMAC-signed HTTP API, reached by the Worker through a Cloudflare Tunnel (Workers VPC binding). |

## Why a sidecar at all

The Worker is good at request-scoped work and bad at everything that outlives a
request: a job that must be retried for ten minutes, a file that has to be
rewritten next to the bytes, a slow third-party call. Those live here.

- **Turso is the queue.** No in-process queue, no broker: consumers claim rows
  with one atomic `UPDATE … RETURNING`, so several instances can share a database
  and a restart loses at most one lease window.
- **R2 is the object store.** Signed directly with SigV4 over `hyper` — no
  `aws-sdk-s3` (which would raise the MSRV for four operations).
- **The tunnel is the network.** `cloudflared` on the VPS dials out; the origin
  never gets a public hostname or an open port.
- **The signature is the identity.** Every `/api/v1/*` request carries
  `X-Signature` + `X-Timestamp` + `X-Request-Id`, verified in constant time with a
  ±5 min window and a replay cache.

## Commands

Run from `apps/core/`:

```bash
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
cargo test
```

From the repository root (wrappers):

```bash
pnpm core:lint     # fmt --check + clippy -D warnings
pnpm core:test     # cargo test
pnpm dev:core      # run the core locally; finds apps/core/flarestarter-core/config.dev.toml
pnpm core:build    # release build
pnpm core:secret   # print a fresh HMAC shared secret
pnpm core:migrate  # apply migrations and exit
```

Local development:

```bash
cd apps/core/flarestarter-core
cp config.dev.example.toml config.dev.toml     # then set [http] hmac_secrets
chmod 600 config.dev.toml                    # CORE_ENV=dev is the default
cargo run -p flarestarter-core          # 127.0.0.1:8080, file:./data/core.db
```

Then in the app: `RUST_CORE_ENABLED=true`,
`RUST_CORE_BASE_URL=http://127.0.0.1:8080`,
`RUST_CORE_HMAC_SECRET=<the same secret>` in `apps/web/.dev.vars`.

Deployment (systemd, tunnel, VPC binding, secret rotation):
[`flarestarter-core/deploy/README.md`](flarestarter-core/deploy/README.md). The
wire contract, from both sides: `/docs/platform/rust-core` in the app.

## Rules

Read [`AGENTS.md`](AGENTS.md) before editing. The short version: Turso is the
only queue, every terminal write is guarded by `status = 'sending' AND attempts = ?`,
SQL is a migration that also works over a remote connection, and a secret or a
payload never reaches a log line.
