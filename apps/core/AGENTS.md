# AGENTS.md — apps/core/

Repository-wide rules live in the root [`AGENTS.md`](../../AGENTS.md). This Cargo
workspace is one release unit, outside Cloudflare Workers. It lives under `apps/` only so the monorepo has a single apps root — the `package.json` next to `Cargo.toml` declares no dependencies and exists purely to expose `pnpm core:*` scripts.

## Scope

- **Owns**: `flarestarter-core` — the Turso job queue, the R2 object store, the
  HMAC-signed HTTP API and the consumer loop.
- **Does not own**: platform D1 databases, auth/sessions, billing, the admin UI,
  or anything rendered by the Worker. Do not add `node_modules` or wrangler
  configs under `apps/core/`, and never add npm dependencies to its
  `package.json` — it is a script shim, not an npm package.
- **One process, one job.** Job handlers are registered in
  `worker::Registry::with_builtins()` / your own `Registry::with(...)` in `main`.
  Do not grow a second long-running service inside this crate.

## Configuration

- **One file per environment, chosen by `CORE_ENV`.** `config.dev.toml` for
  `dev` (the default), `config.prod.toml` for `production`; `--config` /
  `CORE_CONFIG` override the lookup. The names are what keep a stray `cargo run`
  off the production database, so never add a shared `config.toml` fallback in
  new code — the legacy name is accepted only so older deployments keep booting.
- **Both templates live in the crate** (`config.dev.toml.example`,
  `config.prod.toml.example`) and both must stay runnable: adding a required key
  means editing both.
- **`CORE_ENV` is a filename fragment.** Only `[A-Za-z0-9_-]`; refuse rather than
  sanitise, because a rewritten value is a process aimed at the wrong database.

## Commands

From `apps/core/` (or via `pnpm core:lint` / `pnpm core:test` from the repo root): `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`,
`cargo test`. All three must be green; `cargo clippy` is the gate, not advice.

## Working rules

- **Turso is the queue, and the attempt number is the guard.** Every terminal
  write is `… WHERE id = ? AND status = 'sending' AND attempts = ?`. Guarding on
  status alone lets a consumer whose lease expired overwrite the attempt that
  replaced it. Never add an in-process queue, cache or counter as truth.
- **Migrations are embedded SQL.** Add the file under
  `flarestarter-core/migrations/`, register it in `store::MIGRATIONS`, and keep it
  runnable over a **remote** connection: no `CREATE TEMP`, no virtual tables, no
  `ATTACH`/`DETACH`. `store::tests::migrations_avoid_statements_a_remote_connection_refuses`
  enforces this, and the failure mode otherwise is a restart loop in production
  after a migration that only ever ran locally.
- **The signature contract has two halves.** `auth/signature.rs` and
  `apps/web/src/features/rust/signature.ts` in the app build the same canonical string;
  the test vector is duplicated in both test suites on purpose. Change one, change
  both, or one of the two goes red — that is the point. Never re-normalise the
  query: it is signed as sent.
- **One rejection reason to the caller, the real one to the log.** Every failed
  signature is the same opaque `401 unauthorized`; the reason (`stale_timestamp`,
  `replayed`, `bad_signature`) goes to `tracing`. Do not put the reason in the
  response.
- **Secrets and payloads never reach a log.** No `Debug` impl may print a secret
  (`SignatureVerifier` and `R2Config` are redacted by hand), no log line may
  include a job payload, an object body or a request header value.
- **Handlers are idempotent and short.** A lease that expires mid-handler
  requeues the job, so it can run twice. `HandlerError::permanent` for "will never
  work", `HandlerError::temporary` for everything else — do not burn the attempt
  budget on backoff for a malformed payload.
- **The API and the Worker types move together.** `src/api/*` structs are the
  source of truth; `apps/web/src/features/rust/api.ts` mirrors them. Adding a field is
  safe, renaming one is a breaking change.
- **Real I/O in tests.** No mocking `libsql` or R2: the queue tests use a real
  temp-file database and the API tests drive a real router through `tower`, because
  lease/guard behaviour is exactly what a mock would paper over.
