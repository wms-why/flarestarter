# AGENTS.md

Guide for AI coding agents (Claude Code, Codex, etc.) working in this repo.

## What this is

FlareStarter — a Cloudflare-native SaaS starter on **TanStack Start + Cloudflare Workers**: D1 (SQLite) + KV, Drizzle ORM, better-auth, pluggable billing (`BILLING_PROVIDERS`: Stripe / Waffo / Creem / PayPal / Dodo), Flowmails for email, Tailwind v4. Clone it and build your product on top.

## Structure

pnpm workspace monorepo（`pnpm-workspace.yaml` → `apps/*`、`packages/*`）：

- `apps/web/` — 产品本体。**下文所有 `src/…`、`drizzle/`、`e2e/`、`scripts/` 路径都相对于 `apps/web/`**；`@/*` 别名指向 `apps/web/src/*`。
- `apps/core/` — Rust 内核（Cargo workspace），规则见 `apps/core/AGENTS.md`。
- `packages/` — 预留：抽出共享包时放这里（目前为空）。
- 根 `package.json` 不声明任何依赖，只有转发脚本；`pnpm install` 必须在**仓库根**跑。

`apps/web` 内部（现有名册用 `ls src/features` / `ls src/routes` 看，别靠这份文档）：

- `src/features/*` — 纵向切片，自包含（schema / server fns / actions / components / i18n）。
- `src/routes/{-$locale}/` — 文件路由，可选 locale 前缀（`/` = en，`/zh` = zh）；`api` / `sitemap` / `robots` / `docs` 在 locale 组之外。
- `src/components/` — `ui/` 基元、`marketing/` 落地页、`app/` 外壳、`brand/`。
- `src/db/` — Drizzle client + `schema.ts` barrel；表在 `src/db/tables/` 与各 feature 的 `*.schema.ts`。
- `src/content/docs/` — 站内文档。动 Workers/D1 细节前先读 `platform/cf-gotchas.mdx`。

## Conventions

- **Env 文件按环境分两份，名字固定，不许再增加第三种。**
  - **TanStack 全站（本仓 `apps/web`）：** `.env.dev`（开发，`vite dev` 读）与 `.env.prod`（生产，`vite build` 读）。模板入库（`.env.dev.example` / `.env.prod.example`），真实值 git-ignored。`vite.config.ts` 的 `envModeFor()`（定义在 `src/lib/env-file.ts`，门禁 `env-file.node.test.ts`）把 mode 归一成 `dev` / `prod` 再 `loadEnv`，所以 `.env` / `.env.local` / `.env.production` 一律**不生效**——写了也没用。
  - **Rust（本仓 `apps/core`）：** `config.dev.toml` / `config.prod.toml`，按 `CORE_ENV` 选（默认 `dev`），规则见 `apps/core/AGENTS.md`。
  - 运行时密钥是另一层，不跟着改名：Worker 用 `.dev.vars`（本地）/ `wrangler secret put`（生产）；Rust 用配置文件里的 `hmac_secrets`，两者永不合并。
- **Env:** 从 `@/lib/env` 读（它 re-export `cloudflare:workers`）。**禁止 `process.env`。** server-only 模块里**惰性**读（`const { env } = await import('@/lib/env')`），让纯核心保持 node 可测。构建期值（如 `GA_MEASUREMENT_ID`）是另一回事：由 Vite `define` 内联，读 `.env.dev` / `.env.prod` / shell env，永不从 worker env 读。
- **Brand 是配置，不是字面量。** 唯一来源 `src/lib/brand.ts`（`APP_NAME` / `APP_URL` / `APP_GITHUB_URL` / `APP_LEGAL_NAME`），与 `GA_MEASUREMENT_ID` 同样由 `vite.config.ts` 内联。组件、meta、server 模块里都不许写 `'FlareStarter'`；带品牌的文案用 `{app}` 占位符（`translate()` 全局注入）。**读 `APP_GITHUB_URL` 必须判空**——运营隐藏仓库链接时它是 `''`，不判空会渲染出死链 `href=""`。细节见 `src/content/docs/customization/branding.mdx`。
- **i18n:** 三条硬规则——(1) 文案跟着读它的页面走：`src/features/<feature>/i18n/{en,zh}.ts`，无归属的放 `src/features/i18n/slices/<id>/`，外壳词与**全部 `head()` SEO 文案**在 `src/features/i18n/core/`；路由用 `staticData: { copy: [...] }` 声明（子路由继承祖先）。(2) `t()` 只接受真实 key，**占位符参数由 key 推出类型**（`{name}` 少传/拼错编译不过）；品牌写 `{app}`；数组文案用 `useDict()`；直接 `import` 字典文件会被 ESLint 拦；`en.ts` 加 key 强制 `zh.ts` 补齐。(3) 门禁 `pnpm check`（含 `i18n.*.node.test.ts`）+ `pnpm build && pnpm budget` + `pnpm e2e`。细节见 `src/content/docs/features/i18n.mdx`。
- **DB:** Drizzle + D1 migrations——`pnpm db:generate` 再 `pnpm db:migrate:local`；新表登记进 `src/db/schema.ts`。
- **No mock, graceful degradation:** 可选集成（email、各计费商、Turnstile、Sentry）在缺 env key 时自动关闭，保持这个行为。（Cloudflare Web Analytics 不需要 key，边缘注入。）GA4 是唯一的构建期开关：`GA_MEASUREMENT_ID` 为空时 `vite.config.ts` 把 GA loader 别名到 no-op stub，GA 代码不进 bundle。
- **Email provider:** 只有 Flowmails（`EMAIL_FLOWMAILS_APIKEY`）；key 查找与 `EMAIL_FROM` 解析都在 `src/features/email/provider.ts`，要扩展改那里，别在调用点分支。
- **Feature switches 同时管可见性与入口。** `CREDITS_ENABLED`（`src/features/credits/credits-switch.ts`）是模板，完整规则见 `src/content/docs/features/credits.mdx`。不可协商的最小集：
  - 关闭时每个渲染面（路由、导航项、dashboard 卡片、账户页区块、admin 统计卡、i18n 标签）**什么都不渲染**；客户端从 `rootRoute.useLoaderData()` 读 `publicFlags.creditsEnabled` / `adminFlags.rustEnabled`（后者只有 `ADMIN_EMAILS` 里的管理员才非空），**不许 import `@/lib/env`**（会拖进 `cloudflare:workers`）。
  - 每个 credits server fn 声明 `.middleware([...])`：非 admin 面用 `requireFeature('credits')`，admin 面用 `[adminMiddleware, requireFeature('credits')]`（顺序固定，`adminMiddleware` 在前）；`src/architecture.node.test.ts` 的 AST 门禁会扫 `features/credits/**`。隐藏按钮不是边界——server fn 是能直接调的网络端点。
  - 路由关闭时 `throw notFound()`，不 redirect——被关掉的 URL 不留痕迹。
  - **数据层故意不受开关管**：webhook / 退款 / cron backfill 关闭时照样写账本，余额不会被困住。永远不要在 `credits.server.ts` 里加开关判断。
  - 新增 credits 面时：把该面补进 `credits-switch.ts` 文件头的 surface 列表，并给测试加开关关闭的用例。
- **Routes:** 加完路由先跑 `pnpm build` 再 `pnpm typecheck`（路由树是构建时生成的）。
- **Tests:** Vitest——node pool（`*.node.test.ts`）测纯逻辑，workers pool（`*.workers.test.ts*`）测 D1。workers pool **不会**自动应用 migrations，但**禁止**手写 `CREATE TABLE`：`beforeAll` 里 `await applyMigrations(env.DB)`（`src/db/test-db.ts`，用 `import.meta.glob('../../drizzle/*.sql', { query: '?raw', eager: true })` 读真实迁移，同一文件内重复调用是 no-op，要清库用 `resetTestDb`）。手写 DDL 会与 migration 漂移，`src/architecture.node.test.ts` 会拦（扫 `src/**` 里的 SQL 字面量）。
- **架构边界由 `src/architecture.node.test.ts` 守着**（TS 编译器 API）：`src/lib/**` 不许 import `src/features/**`（lib 是底座，features 反过来依赖它）、`src/components/**` 不许 import `@/lib/env`（会拖进 `cloudflare:workers`）、`src/**` 不许出现硬编码产品名字面量（品牌走 `@/lib/brand.ts` 与 `{app}` 占位符）、静态 import 图必须无环（`ALLOWED_CYCLES` 为空——billing ↔ credits 已由 `src/lib/billing-providers.ts` 与 `billing/subscription-read.server.ts` 拆开，别再引入新环）。同一批边界在 `eslint.config.js` 里也有对应规则，改边界时两边一起改。
- **TS ↔ Rust 契约有一份共享 fixture：** `apps/core/flarestarter-core/tests/fixtures/wire-contract.json`。Rust `tests/wire_contract.rs` 序列化真实结构体比对，Worker `src/features/rust/contract.node.test.ts` 用 Zod 校验同一份文件并覆盖 501/408/healthz-503 的错误分类。改字段或错误码必须两侧同时改。

### Rust core（Turso + R2，可选）

`apps/core/flarestarter-core` 是常驻进程，不是 Worker、也不是 npm 包（它的 `package.json` 只用来暴露 `pnpm core:*` 脚本）。Worker 经 Cloudflare Tunnel 调它，`RUST_CORE_TRANSPORT` 选路：`binding`（Workers VPC）/ `http`（隧道 hostname + Access service token）/ `auto`（默认）。契约与部署见 `src/content/docs/platform/rust-core.mdx` 与 `apps/core/flarestarter-core/deploy/README.md`；crate 级规则（Turso 队列守卫、handler 幂等、密钥与 payload 不进日志、按环境分配置文件）见 `apps/core/AGENTS.md`。Worker 侧只需记三条：

- **开关两侧都管。** `RUST_CORE_ENABLED` 默认关闭：`/admin/rust` 关闭时 404、导航隐藏；每个 server fn 声明 `.middleware([adminMiddleware, requireFeature('rust')])`，关闭时一个字节都不签出去。规则同 `CREDITS_ENABLED`。
- **签名契约有两份实现。** `src/features/rust/signature.ts` 与 `apps/core/flarestarter-core/src/auth/signature.rs` 共用同一个测试向量；改规范串必须两边一起改，否则两边一起红。查询串按原样签名，不重新编码。
- **部署 = 本地编译 + 只上传二进制。** `cargo build --release`（架构/libc 不同就 cross-compile）后 `scp` 产物——**不要**把 VPS 当编译机：主机不装工具链、不留 `target/`，线上编译会把一次部署变成一段停机的编译窗口，还多一份编译器依赖面。命令见 `apps/core/flarestarter-core/deploy/README.md`。
- **门禁：** `pnpm core:lint`（fmt + clippy -D warnings）与 `pnpm core:test`。

## Commands

全部在**仓库根**跑（根脚本 `--filter` 到 `apps/web` / `apps/core`）；完整脚本表看根 `package.json`（`pnpm run`）。

```bash
pnpm check                     # typecheck + lint + test —— 提交前必须绿
pnpm check:all                 # check + build + budget + core:lint + core:test —— 全仓门禁
pnpm build && pnpm budget      # i18n 体积门禁
pnpm e2e                       # Playwright
pnpm core:lint && pnpm core:test

pnpm dev                       # vite dev on :3000
pnpm db:migrate:local          # 本地应用 D1 migrations
pnpm deploy:prod              # 构建 + 部署生产（手动，无 CI）
pnpm dev:core                  # 本地跑 Rust core（需 apps/core/flarestarter-core/config.dev.toml）
pnpm core:secret               # 打印一个新的 RUST_CORE_HMAC_SECRET
```

## 本地约定

本模板下游项目自己的约定放这里（或拆到 `AGENTS.local.md`，用 `@AGENTS.local.md` 引入）。
上游内容保持原样，下游只在自己的段落里追加——这样同步上游时 `AGENTS.md` 不会每次冲突。

下游的品牌值不要写进本文档，改 `apps/web/.env.dev`（开发）或 `.env.prod`（生产）的 `APP_*` 即可（见 [品牌与元数据](apps/web/src/content/docs/customization/branding.mdx)）。
