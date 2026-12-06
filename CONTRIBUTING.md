# Contributing to FlareStarter

Thanks for your interest in improving FlareStarter! This is a starter template, so
the bar is: changes should keep it **honest** (no mocked/stubbed features), lean,
and runnable on the Cloudflare free-to-cheap stack.

## Prerequisites

- **Node 22+**
- A Cloudflare account (free tier is enough)
- `wrangler` ships as a dev dependency — no global install needed

## Repository layout

pnpm workspace monorepo — run every command from the **repo root**:

| Path | What |
|------|------|
| `apps/web/` | the product: TanStack Start + Cloudflare Workers (own `package.json`, `@flarestarter/web`) |
| `apps/core/` | the optional Rust core — a Cargo workspace; its `package.json` only exposes `pnpm core:*` scripts |
| `packages/` | reserved for shared packages |

The root `package.json` has no dependencies; its scripts forward to the apps
(`pnpm build` = `pnpm --filter @flarestarter/web build`). `pnpm install` must run at the root.

## Local setup

```bash
pnpm install
cp apps/web/wrangler.example.jsonc apps/web/wrangler.jsonc   # fill in your own resource ids
cp apps/web/.dev.vars.example apps/web/.dev.vars   # everything is optional locally; blanks degrade gracefully
pnpm db:migrate:local         # create the local D1 schema
pnpm dev                      # http://localhost:3000
```

## The checks (must pass before a PR)

CI runs exactly these — run them locally first:

```bash
pnpm lint        # eslint
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest (node unit + workers/D1 integration)
pnpm build       # production build
```

## Conventions

- **Branch** off `main`: `feat/...`, `fix/...`, `docs/...`, `chore/...`.
- **Commits**: [Conventional Commits](https://www.conventionalcommits.org) (`feat(storage): ...`, `fix(billing): ...`). Keep them scoped and self-describing.
- **Code style**: match the surrounding file. Features live as self-contained vertical slices under `apps/web/src/features/<name>/`; never hand-write owner filters — use `scopeFromUser`/`ownedBy`/`withOwner` from `apps/web/src/db/scope.ts`.
- **Env access**: only via `apps/web/src/lib/env.ts` (never `process.env`). New vars go in `apps/web/wrangler.jsonc` vars, `apps/web/.dev.vars.example`, and the zod schema in `apps/web/src/lib/env-validate.ts`.
- **Tests**: name them `*.node.test.ts` (pure/node pool) or `*.workers.test.ts` (real D1/R2 via miniflare). Add tests for new logic.
- **Docs**: if you change setup/deploy/behaviour, update the relevant file in `apps/web/src/content/docs/`.

## Database gotcha

Local D1 state persists under `apps/web/.wrangler/state`. If you switch between branches with
**different migrations**, the local DB can drift (a table from another branch lingers
with the wrong shape). Reset it:

```bash
pnpm db:reset:local   # wipe + re-migrate + re-seed
```

## Cloudflare/workerd notes

The runtime is workerd, not Node — some npm packages won't work (e.g. React Email).
See [`apps/web/src/content/docs/platform/cf-gotchas.mdx`](apps/web/src/content/docs/platform/cf-gotchas.mdx) before reaching for a dependency.

## Reporting bugs / proposing features

Open an issue with repro steps (bugs) or the problem you're solving (features). For
security issues, **do not** open a public issue — see [`SECURITY.md`](SECURITY.md).

## License

By contributing, you agree your contributions are licensed under the
[Apache License 2.0](LICENSE).
