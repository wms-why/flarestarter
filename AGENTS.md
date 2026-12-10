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
- `src/db/` — Drizzle client、`schema.ts` barrel、`test-db.ts`。表定义全部在所属 feature 的 `*.schema.ts`，由 barrel re-export——没有单独的 `tables/` 目录。
- `src/content/docs/` — 站内文档。动 Workers/D1 细节前先读 `platform/cf-gotchas.mdx`。

## Conventions

- **Env 文件按环境分两份，名字固定，不许再增加第三种。**
  - **TanStack 全站（本仓 `apps/web`）：** `.env.dev`（开发，`vite dev` 读）与 `.env.prod`（生产，`vite build` 读）。模板入库（`.env.dev.example` / `.env.prod.example`），真实值 git-ignored。`vite.config.ts` 的 `envModeFor()`（定义在 `src/lib/env-file.ts`，门禁 `env-file.node.test.ts`）把 mode 归一成 `dev` / `prod` 再 `loadEnv`，所以 `.env` / `.env.local` / `.env.production` 一律**不生效**——写了也没用。
  - **Rust（本仓 `apps/core`）：** `config.dev.toml` / `config.prod.toml`，按 `CORE_ENV` 选（默认 `dev`），规则见 `apps/core/AGENTS.md`。
  - 运行时密钥是另一层，不跟着改名：Worker 用 `.dev.vars`（本地）/ `wrangler secret put`（生产）；Rust 用配置文件里的 `hmac_secrets`，两者永不合并。
- **Env:** 从 `@/lib/env` 读（它 re-export `cloudflare:workers`）。**禁止 `process.env`。** server-only 模块里**惰性**读（`const { env } = await import('@/lib/env')`），让纯核心保持 node 可测。构建期值（如 `GA_MEASUREMENT_ID`）是另一回事：由 Vite `define` 内联，读 `.env.dev` / `.env.prod` / shell env，永不从 worker env 读。
- **Brand 是配置，不是字面量。** 唯一来源 `src/lib/brand.ts`（`APP_NAME` / `APP_URL` / `APP_GITHUB_URL` / `APP_LEGAL_NAME`），与 `GA_MEASUREMENT_ID` 同样由 `vite.config.ts` 内联。组件、meta、server 模块里都不许写 `'FlareStarter'`；带品牌的文案用 `{app}` 占位符（`translate()` 全局注入）。**读 `APP_GITHUB_URL` 必须判空**——运营隐藏仓库链接时它是 `''`，不判空会渲染出死链 `href=""`。细节见 `src/content/docs/customization/branding.mdx`。
- **i18n:** 三条硬规则——(1) 文案跟着读它的页面走：`src/features/<feature>/i18n/{en,zh}.ts`，无归属的放 `src/features/i18n/slices/<id>/`，外壳词与**全部 `head()` SEO 文案**在 `src/features/i18n/core/`；路由用 `staticData: { copy: [...] }` 声明（子路由继承祖先）。(2) `t()` 只接受真实 key，**占位符参数由 key 推出类型**（`{name}` 少传/拼错编译不过）；品牌写 `{app}`；数组文案用 `useDict()`；直接 `import` 字典文件会被 ESLint 拦；`en.ts` 加 key 强制 `zh.ts` 补齐。(3) 门禁 `pnpm check`（含 `i18n.*.node.test.ts`）+ `pnpm build && pnpm budget` + `pnpm e2e`。细节见 `src/content/docs/features/i18n.mdx`。
- **DB:** Drizzle + D1 migrations——`pnpm db:generate` 再 `pnpm db:migrate:local`；新表写进所属 feature 的 `*.schema.ts` 并登记进 `src/db/schema.ts`。`drizzle/0000_initial.sql` 是唯一（已 squash 的）初始迁移，之后只追加增量。
- **No mock, graceful degradation:** 可选集成（email、各计费商、Turnstile、Sentry）在缺 env key 时自动关闭，保持这个行为。（Cloudflare Web Analytics 不需要 key，边缘注入。）GA4 是唯一的构建期开关：`GA_MEASUREMENT_ID` 为空时 `vite.config.ts` 把 GA loader 别名到 no-op stub，GA 代码不进 bundle。
- **Email provider:** 只有 Flowmails（`EMAIL_FLOWMAILS_APIKEY`）；key 查找与 `EMAIL_FROM` 解析都在 `src/features/email/provider.ts`，要扩展改那里，别在调用点分支。
- **Feature flags 只有一个登记处：`src/lib/features.ts`。** 每个 `FEATURE_FLAGS` 条目自带 `envKey` / `defaultEnabled` / `visibility`，`FeatureFlagId`、`PublicFlags`、`AdminFlags` 都从这张表推导——新增开关不许再手写“读 env、parse boolean、默认关”。`resolvePublicFlags()` 的返回值进根 loader，客户端用 `useLoaderData()` 读；`resolveAdminFlags()` 只给 `ADMIN_EMAILS` 里的管理员，绝不进匿名响应。服务端一律走 `src/server/middleware.ts` 的三个中间件，顺序固定：`authMiddleware`（未登录 → 登录页）、`adminMiddleware`（非管理员 → `notFound()`，必须排最前）、`requireFeature(id)`（开关关 → `notFound()`，admin 面排在 `adminMiddleware` **之后**）。
- **日志与报错走统一入口。** `src/lib/logger.ts` 是纯模块（不碰 `@/lib/env`、不 import features）：一行一个 JSON，写入前按 key 递归打码（`[redacted]`），永不抛错。服务端 catch 块用 `src/server/error-reporting.ts` 的 `reportError(scope, err, meta)`——日志与 Sentry 同时写，没 `SENTRY_DSN` 时自动退化成只写日志。不在业务代码里 `console.log`，也不把密钥或 payload 拼进日志/错误消息。
- **定价的可定制面是 `src/features/billing/plans.config.ts`。** 档位、价格、`productIds`、权益条目、每月 credits 额度全在这一个数据文件里（无运行时 import，server / client 都直接读）；`plans.ts` 只放纯函数（`tierById` / `priceFor` / `tierForProduct` / `configuredProviders` …）并把数据与类型全部 re-export，所以 **import 一律写 `@/features/billing/plans`**。服务商 id 的唯一来源是 `src/lib/billing-providers.ts`（`PROVIDER_IDS` / `ProviderId`），`lib` 不许反过来 import features。
- **Env 模板三件套由 `src/lib/env-parity.node.test.ts` 守着。** `env-validate.ts` 的 key 集合必须与 `.dev.vars.example`、`wrangler.example.jsonc` 的 `vars`、生成的 `worker-configuration.d.ts` **双向**一致，占位符不许长得像真密钥。加一个 env key 就要同时补齐四处，否则 `pnpm check` 直接红。
- **Feature switches 同时管可见性与入口。** `CREDITS_ENABLED`（定义在 `src/lib/features.ts`，切片视图在 `src/features/credits/credits-switch.ts`）是模板，完整规则见 `src/content/docs/features/credits.mdx`。不可协商的最小集：
  - 关闭时每个渲染面（路由、导航项、dashboard 卡片、账户页区块、admin 统计卡、i18n 标签）**什么都不渲染**；客户端从 `rootRoute.useLoaderData()` 读 `publicFlags.creditsEnabled` / `adminFlags.rustEnabled`（后者只有 `ADMIN_EMAILS` 里的管理员才非空），**不许 import `@/lib/env`**（会拖进 `cloudflare:workers`）。
  - 每个 credits server fn 声明 `.middleware([...])`：非 admin 面用 `requireFeature('credits')`，admin 面用 `[adminMiddleware, requireFeature('credits')]`（顺序固定，`adminMiddleware` 在前）；`src/architecture.node.test.ts` 的 AST 门禁会扫 `features/credits/**`。隐藏按钮不是边界——server fn 是能直接调的网络端点。
  - 路由关闭时 `throw notFound()`，不 redirect——被关掉的 URL 不留痕迹。
  - **数据层故意不受开关管**：webhook / 退款 / cron backfill 关闭时照样写账本，余额不会被困住。永远不要在 `credits.server.ts` 里加开关判断。
  - 新增 credits 面时：把该面补进 `credits-switch.ts` 文件头的 surface 列表，并给测试加开关关闭的用例。
- **Routes:** 加完路由先跑 `pnpm build` 再 `pnpm typecheck`（路由树是构建时生成的）。
- **Tests:** Vitest——node pool（`*.node.test.ts`）测纯逻辑，workers pool（`*.workers.test.ts*`）测 D1。workers pool **不会**自动应用 migrations，但**禁止**手写 `CREATE TABLE`：`beforeAll` 里 `await applyMigrations(env.DB)`（`src/db/test-db.ts`，用 `import.meta.glob('../../drizzle/*.sql', { query: '?raw', eager: true })` 读真实迁移，同一文件内重复调用是 no-op，要清库用 `resetTestDb`）。手写 DDL 会与 migration 漂移，`src/architecture.node.test.ts` 会拦（扫 `src/**` 里的 SQL 字面量）。`drizzle/` 只有一个已 squash 的 `0000_initial.sql`：测试、本地、生产跑的是同一份历史。
- **架构边界由 `src/architecture.node.test.ts` 守着**（TS 编译器 API，`eslint.config.js` 里有对应规则，改边界时两边一起改）：`src/lib/**` 不许 import `src/features/**`（lib 是底座）、`src/components/**` 不许 import `@/lib/env`（会拖进 `cloudflare:workers`）、`src/**` 不许出现硬编码产品名字面量（品牌走 `@/lib/brand.ts` 与 `{app}` 占位符）与手写 DDL（`CREATE TABLE` 之类）、`features/{admin,rust,credits}/**` 的每个 server fn 必须声明中间件且顺序固定（`adminMiddleware` 在前，`requireFeature` 在后）、静态 import 图必须无环（`ALLOWED_CYCLES` 为空——billing ↔ credits 已由 `src/lib/billing-providers.ts` 与 `billing/subscription-read.server.ts` 拆开，别再引入新环）。
- **TS ↔ Rust 契约有一份共享 fixture：** `apps/core/flarestarter-core/tests/fixtures/wire-contract.json`。Rust `tests/wire_contract.rs` 序列化真实结构体比对，Worker `src/features/rust/contract.node.test.ts` 用 Zod 校验同一份文件并覆盖 501/408/healthz-503 的错误分类。改字段或错误码必须两侧同时改。

### Rust core（Turso + R2，可选）

`apps/core/flarestarter-core` 是常驻进程，不是 Worker、也不是 npm 包（它的 `package.json` 只用来暴露 `pnpm core:*` 脚本）。Worker 经 Cloudflare Tunnel 调它，`RUST_CORE_TRANSPORT` 选路：`binding`（Workers VPC）/ `http`（隧道 hostname + Access service token）/ `auto`（默认）。契约与部署见 `src/content/docs/platform/rust-core.mdx` 与 `apps/core/flarestarter-core/deploy/README.md`；crate 级规则（Turso 队列守卫、handler 幂等、密钥与 payload 不进日志、按环境分配置文件）见 `apps/core/AGENTS.md`。Worker 侧只需记三条：

- **开关两侧都管。** `RUST_CORE_ENABLED` 默认关闭：`/admin/rust` 关闭时 404、导航隐藏；每个 server fn 声明 `.middleware([adminMiddleware, requireFeature('rust')])`，关闭时一个字节都不签出去。规则同 `CREDITS_ENABLED`。
- **签名契约有两份实现。** `src/features/rust/signature.ts` 与 `apps/core/flarestarter-core/src/auth/signature.rs` 共用同一个测试向量；改规范串必须两边一起改，否则两边一起红。查询串按原样签名，不重新编码。
- **部署 = 本地编译 + 只上传二进制。** `cargo build --release`（架构/libc 不同就 cross-compile）后 `scp` 产物——**不要**把 VPS 当编译机：主机不装工具链、不留 `target/`，线上编译会把一次部署变成一段停机的编译窗口，还多一份编译器依赖面。命令见 `apps/core/flarestarter-core/deploy/README.md`。
- **门禁：** `pnpm core:lint`（fmt + clippy -D warnings）与 `pnpm core:test`。

## Commands

全部在**仓库根**跑（根脚本 `--filter` 到 `apps/web` / `apps/core`）；完整脚本表看根 `package.json`（`pnpm run`）。**唯一门禁是 `pnpm check:all`**——typecheck + eslint + 全部 node/workers 测试 + build + i18n budget + Rust fmt/clippy/test，它绿了才算完成。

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
