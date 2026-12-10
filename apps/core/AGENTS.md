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
  `dev` (the default), `config.prod.toml` for `prod` — and `production` is an
  accepted alias for `prod`, because that is how the systemd unit spells it.
  `--config` / `CORE_CONFIG` override the lookup. The names are what keep a stray
  `cargo run` off the production database, so never add a shared `config.toml`
  fallback in new code — the legacy name is accepted only so older deployments
  keep booting.
- **The lookup searches several directories on purpose.** `.` (cwd = the crate,
  `cargo run` there), `flarestarter-core/` (cwd = `apps/core`, which is what
  `pnpm dev:core` does), `apps/core/flarestarter-core/` (cwd = repo root), then
  `/etc/flarestarter-core`. Adding a documented run method means adding its
  directory here, or the config "does not exist" from exactly that one shell.
- **One template is committed: `config.dev.example.toml`.** It documents every
  key, `[r2]` included (commented out). Production copies it to `config.prod.toml`
  and swaps in remote Turso + R2. The real `config.dev.toml` / `config.prod.toml`
  are git-ignored (`apps/core/.gitignore`), so a new required key means editing the
  committed template **and** the ignored file on the host — the template is what
  the deploy docs copy from.
- **`CORE_ENV` is a filename fragment.** Only `[A-Za-z0-9_-]`; refuse rather than
  sanitise, because a rewritten value is a process aimed at the wrong database.

## Deployment

- **Build locally, ship the binary — do not make the server a compiler.**
  `cargo build --release -p flarestarter-core` on your own machine, cross-compile
  for the host's libc when they differ (`--target x86_64-unknown-linux-gnu`),
  then `scp` the single artifact. The VPS is a runtime host: it has no toolchain,
  no `target/` cache and no memory headroom, so building there turns every deploy
  into a multi-minute compile inside the outage window and adds a compiler plus
  its dependency downloads to the box you are trying to keep minimal. Steps:
  [`flarestarter-core/deploy/README.md`](flarestarter-core/deploy/README.md).

## Commands

From `apps/core/` (or via `pnpm core:lint` / `pnpm core:test` from the repo root): `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`,
`cargo test`. All three must be green; `cargo clippy` is the gate, not advice.

## Working rules

- **Turso is the queue, and the attempt number is the guard.** Every terminal
  write is `… WHERE id = ? AND status = 'sending' AND attempts = ?`. Guarding on
  status alone lets a consumer whose lease expired overwrite the attempt that
  replaced it. Never add an in-process queue, cache or counter as truth.
- **Migrations are embedded SQL, and each file is applied once by name.** Add the
  file under `flarestarter-core/migrations/`, register it in `store::MIGRATIONS`,
  and keep it runnable over a **remote** connection: no `CREATE TEMP`, no virtual
  tables, no `ATTACH`/`DETACH`.
  `store::tests::migrations_avoid_statements_a_remote_connection_refuses`
  enforces this, and the failure mode otherwise is a restart loop in production
  after a migration that only ever ran locally. `0001_init.sql` and
  `0002_indexes.sql` are already applied in production: never edit their contents
  (a changed file does not re-run), append a new numbered file instead. Every
  statement is still written to be idempotent (`IF NOT EXISTS`) because a crashed
  run can execute half a file before `schema_migration` is written.
- **The signature contract has two halves.** `auth/signature.rs` and
  `apps/web/src/features/rust/signature.ts` in the app build the same canonical string;
  the test vector is duplicated in both test suites on purpose. Change one, change
  both, or one of the two goes red — that is the point. Never re-normalise the
  query: it is signed as sent.
- **The credential headers are checked before the body is read.** Header shape,
  clock window and request-id format are all decidable without the body, so an
  unauthenticated caller is refused before the process buffers up to
  `http.max_body_bytes` (10 MiB) on its behalf. Only a request whose headers
  passed gets its body buffered (under the same cap), and only a request whose
  HMAC matched enters the replay cache. Do not reorganise that middleware into
  "buffer, then verify".
- **One rejection reason to the caller, the real one to the log.** Every failed
  signature is the same opaque `401 unauthorized`; the reason (`stale_timestamp`,
  `replayed`, `bad_signature`) goes to `tracing`. Do not put the reason in the
  response. `5xx` is opaque for the same reason: `AppError::Internal` answers
  `internal server error` / `internal_error` and keeps the libSQL/R2 text (which
  can contain a path or a secret fragment) in the log.
- **Secrets and payloads never reach a log.** No `Debug` impl may print a secret:
  `Config` (and its `RawConfig`, `Http`, `Turso`, `R2Section` pieces),
  `SignatureVerifier`, `R2Config` / `R2Client` and `AppState` are all written by
  hand and print `<redacted>` / `<N redacted>`. No log line may include a job
  payload, an object body or a request header value. Never `#[derive(Debug)]` on a
  struct that holds a secret — the next `{:?}` in a `tracing` call is the leak.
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
- **Two of the suites are contracts, not unit tests.** `tests/wire_contract.rs`
  serialises the real response structs and compares them to
  `tests/fixtures/wire-contract.json`, the same file the Worker validates against
  Zod (`apps/web/src/features/rust/contract.node.test.ts`) — renaming a field or
  dropping `Option` has to break both sides at once. `tests/r2_integration.rs`
  runs the R2 client against a real local S3 stub and a real signed router (HMAC
  in, SigV4 out) over TCP, so a signer that drifts or a dropped header fails here
  instead of in production behind an opaque 403.
