# AGENTS.md

Guide for AI coding agents (Claude Code, Codex, etc.) working in this repo.

## What this is

FlareStarter — a Cloudflare-native SaaS starter on **TanStack Start + Cloudflare Workers**, with D1 (SQLite) + KV, Drizzle ORM, better-auth, Stripe, Flowmails for email, and Tailwind v4. Clone it and build your product on top.

## Structure

- `src/features/*` — vertical feature slices, each self-contained (schema / server fns / actions / components): `admin`, `analytics`, `audience`, `auth`, `billing`, `changelog`, `credits`, `docs`, `email`, `i18n`, `maintenance`, `notifications`, `seo`, `storage`, `theme`, `waitlist`.
- `src/routes/{-$locale}/` — file-based routes with an optional locale prefix (`/` = en, `/zh` = zh). Top-level routes (`api`, `sitemap`, `robots`, `docs`) live outside the locale group.
- `src/components/` — `ui/` primitives + `marketing/` landing + `app/` shell.
- `src/db/` — Drizzle client + `schema.ts` barrel; tables in `src/db/tables/` and feature `*.schema.ts`.
- `src/content/docs/` — in-app docs, grouped into `getting-started/`, `features/`, `platform/`, `customization/` (read `platform/cf-gotchas.mdx` before touching Workers/D1 specifics).

## Conventions

- **Env:** read from `@/lib/env` (re-exports `cloudflare:workers`). Never use `process.env`. In server-only modules read env **lazily** inside the function (`const { env } = await import('@/lib/env')`) so pure cores stay node-testable. Build-time values (e.g. `GA_MEASUREMENT_ID`) are a different thing: they are inlined by Vite via `define` in `vite.config.ts` and read from `.env` / CI env — never from the worker env.
- **Brand is configuration, never a literal.** `src/lib/brand.ts` is the single source (`APP_NAME`, `APP_URL`, `APP_GITHUB_URL`, `APP_LEGAL_NAME`), inlined at build time by `vite.config.ts` the same way `GA_MEASUREMENT_ID` is. Read it from there — never write `'FlareStarter'` in a component, meta tag or server module. Copy strings with a brand in them use the `{app}` placeholder, which `translate()` resolves from `APP_NAME` globally (see `src/features/i18n/locale.ts`); so the dictionary values stay `'{app}'` and only `.env` changes when the product is renamed. Anything reading `APP_GITHUB_URL` **must** guard on emptiness — it is `''` when the operator hides the repo link, and an unguarded consumer renders a dead `href=""`.
- **i18n:** 文案跟着读它的页面走——`src/features/<feature>/i18n/{en,zh}.ts`（没有归属 feature 的放 `src/features/i18n/slices/<id>/`），外壳词与**全部 `head()` SEO 文案**在 `src/features/i18n/core/`。路由用 `staticData: { copy: [...] }` 声明自己要哪些切片（子路由继承祖先）；`t()` 只接受真实 key，**占位符由 key 推出参数类型**（`{name}` 少传/拼错编译不过），品牌写 `{app}`（自动注入，可覆盖），数组类文案用 `useDict()`，直接 `import` 字典文件会被 ESLint 拦；`en.ts` 加 key 会强制 `zh.ts` 补齐。门禁：`pnpm test` 的 `i18n.*.node.test.ts`、`pnpm build && pnpm budget`、`pnpm e2e`。细节见 `src/content/docs/features/i18n.mdx`。
- **DB:** Drizzle + D1 migrations — `pnpm db:generate` then `pnpm db:migrate:local`; register new tables in `src/db/schema.ts`.
- **No mock, graceful degradation:** optional integrations (email, Stripe, Turnstile, Sentry) switch off when their env keys are absent — keep that behavior. (Cloudflare Web Analytics needs no key: Cloudflare injects the beacon at the edge.) Google Analytics 4 is the one build-time switch: `GA_MEASUREMENT_ID` is inlined by Vite, and when it is blank `vite.config.ts` aliases the GA loader to a no-op stub so no GA code reaches the bundle.
- **Email provider:** Flowmails only (`EMAIL_FLOWMAILS_APIKEY`); `src/features/email/provider.ts` owns the key lookup and `EMAIL_FROM` parsing — extend it there rather than branching at call sites.
- **Feature switches gate visibility *and* entry points.** `CREDITS_ENABLED` (`src/features/credits/credits-switch.ts`) is the template. If your feature touches credits — or has a switch of its own — it must answer the switch on **both** sides:
  - **Visibility:** every surface it renders (route, nav item, dashboard card, account-page section, admin stat card, i18n label) checks `isCreditsEnabled(env)` / the `creditsEnabled` flag from the root loader and renders **nothing** when off. Client components read the flag from `rootRoute.useLoaderData()`; they must not import `@/lib/env` (it pulls in `cloudflare:workers`).
  - **Entry points:** every credits server fn calls `assertCreditsEnabled(env)` (credits) or gates through `assertCreditsAdmin` (admin) as its **first** statement, *after* auth so a non-admin still gets a 404. Hiding a button is not a boundary — a server fn is a network endpoint and can be called directly, which with the switch off would mint a `credit_account` row and leak ledger data for a feature the operator removed.
  - **Routes** 404 when off (`if (!(await creditsFeatureEnabled())) throw notFound()`), not redirect — a disabled URL should leave no trace.
  - **The data layer is deliberately *not* gated:** webhooks, refunds and the cron backfill still write the ledger with the switch off, so an existing balance is never stranded. Never add a switch check inside `credits.server.ts`.
  - When adding a new credits surface, extend the checklist in the `credits-switch.ts` header comment and add the switch-off case to the tests.
- **Routes:** after adding a route, run `pnpm build` before `pnpm typecheck` (the route tree is generated at build).
- **Tests:** Vitest — node pool (`*.node.test.ts`) for pure logic, workers pool (`*.workers.test.ts`) for D1; the workers pool does NOT auto-apply migrations (hand-create tables in `beforeAll`).

### Rust core（Turso + R2，可选）

`rust/flarestarter-core` 是常驻进程，不在 pnpm workspace 里。Worker 通过 Cloudflare
Tunnel 调用它：`cloudflared` 从 VPS 主动外连（零公网入口），Worker 侧用
`RUST_CORE_TRANSPORT` 选路 —— `binding`（Workers VPC，`vpc_networks`，源站不公开）、
`http`（直连隧道 hostname + Cloudflare Access service token、内网地址或 localhost）、
`auto`（默认，有 binding 就 binding，否则 http）。两种路的签名完全一致：每个请求带
`X-Signature` + `X-Timestamp` + `X-Request-Id`，±5 分钟窗口 + 重放去重。完整契约（规范串、端点、错误码、队列
语义）见 [Rust 内核](/docs/platform/rust-core)，部署见
`rust/flarestarter-core/deploy/README.md`。

要记住的四条：

- **开关两侧都管。** `RUST_CORE_ENABLED` 默认关闭：`/admin/rust` 关闭时 404、导航
  隐藏；每个 server fn 先 `assertAdmin()` 再 `assertRustEnabled(env)`，关闭时一个
  字节都不签出去。规则同 `CREDITS_ENABLED`。
- **签名契约有两份实现。** `src/features/rust/signature.ts` 与
  `rust/flarestarter-core/src/auth/signature.rs` 共用同一个测试向量；改规范串必须
  两边一起改，否则两边一起红。查询串按原样签名，不做重新编码。
- **Turso 是唯一队列。** 终态写入必须带 `status = 'sending' AND attempts = ?` 守卫
  （只守 status 会让过期租约覆盖新一次尝试）；handler 必须幂等（至少一次投递）。
- **密钥与 payload 不进日志。** 客户端只看到 `401 unauthorized`，具体原因只写
  `tracing`。
- **配置按环境分文件。** core 读 `config.<CORE_ENV>.toml`（`dev` 是默认，
  `production` 由 systemd unit 指定），两个文件从不共用密钥或数据库；模板是
  `config.dev.toml.example` / `config.prod.toml.example`，真实文件 gitignore。

门禁：`pnpm core:lint`（fmt + clippy -D warnings）与 `pnpm core:test`；更细的
crate 规则见 `rust/AGENTS.md`。

## Commands

```bash
pnpm dev               # vite dev on :3000
pnpm typecheck         # fumadocs-mdx && tsc --noEmit
pnpm test                  # vitest run
pnpm build             # vite build
pnpm budget            # i18n 体积门禁（需先 build）
pnpm db:migrate:local  # apply D1 migrations locally
pnpm deploy:prod       # CLOUDFLARE_ENV=production build + wrangler deploy (staging: deploy:staging)

pnpm dev:core          # run the Rust core locally (needs rust/flarestarter-core/config.dev.toml)
pnpm core:lint         # cargo fmt --check + cargo clippy -D warnings
pnpm core:test         # cargo test
pnpm core:secret       # print a fresh RUST_CORE_HMAC_SECRET
```

## 本地约定

本模板下游项目自己的约定放这里（或拆到 `AGENTS.local.md`，用 `@AGENTS.local.md` 引入）。
上游内容保持原样，下游只在自己的段落里追加——这样同步上游时 `AGENTS.md` 不会每次冲突。

下游的品牌值不要写进本文档，改 `.env` 的 `APP_*` 即可（见 [品牌与元数据](src/content/docs/customization/branding.mdx)）。
