# 强 i18n 验证改造计划（FlareStarter）

## 0.5 落地状态（已实施）

**决策已定**：D1 DEV 缺 key 直接 throw；D2 文案跟着 feature 走；其余按建议（D3 chrome 进 core、
D4 SEO 进 core、D5 `beforeLoad` context、D6 做 CJK 扫描、D7 不做路由 Lighthouse 门禁）。

**已完成**：P0 + P1 + P2 验证 + P3 大部分。`pnpm test` 全绿（680+ 用例，其中 i18n 相关 31 个）、
`pnpm build` 通过、`pnpm e2e`（i18n 16 条）通过、`pnpm budget` 通过。

落地清单：
- `keys.ts` 的 `DotPaths`/`TranslationKey`；7 处动态 key 收紧为 union；`lookup()` + 缺 key 上报/DEV 抛错。
- 11 份切片字典：`core`（common/chrome/seo，61 key）、`slices/{home,account,misc}`、
  `features/{auth,billing,credits,admin,sponsor,feedback}/i18n`、`features/email/i18n`（server-only）。
- `staticData: { copy: [...] }` + locale 布局 `beforeLoad` 装载；`I18nProvider` 接 `copy`，新增 `useDict()`。
- 4 个路由的硬编码双语 head + 定价页 FAQ 全部进字典；`__root` 兜底 head 按 locale 取 `seo.site.*`。
- 五组 node 门禁（`i18n.*.node.test.ts`）、`scripts/check-i18n-budget.mjs`、`e2e/i18n.spec.ts`、
  `pnpm check`（typecheck + lint + test）、`pnpm budget`（build 之后跑）。
- 文档：`AGENTS.md` i18n 段、`src/content/docs/features/i18n.mdx` 重写、`copy-on-demand.md` 指向本文件。

**与原计划的偏差（都是有意的）**：
1. **core 也进了 entry**，不只是 locale 路由 chunk：`beforeLoad` 与 `slices.ts` 的 loader 表必须随
   router 一起加载，core 是它们的静态依赖。收益仍在页面切片上——entry 从 604.9 kB / 194.5 kB gz
   降到 582.8 kB / 184.5 kB gz（约 -10 kB gz），11 个切片各自成 chunk（0.6–3.1 kB）。
2. **`plans.ts` / `credit-packs.ts` 保留 `{en, zh}` 配置**，没有搬进字典：它们是 fork 时要改的
   配置（含价格、权益、产品 id），拆成字典反而难改。改为在 `i18n.node.test.ts` 用与字典相同的
   标准校验（两语言齐全、en 无中文、占位符一致），并在 CJK 扫描里白名单注明理由。
3. `admin/route.tsx` 声明 `['admin', 'billing', 'credits']`：AppShell 的付款失败横幅与统计卡跨切片，
   与其把这些词搬进 core，不如让 `/admin/*` 多加载两个小切片。
4. `waitlist` 声明 `['misc', 'auth']`：它复用 `AuthCard`（auth 切片）。
5. 新增 `seo.site/terms/privacy`、`billing.faq.*`、`chrome.getStarted/paymentFailedBanner/...`、
   `common.pageOf/free/pro` 等 key；`changelog` 的页面标题留在 misc（head 用 `seo.changelog`）。

**P4 已做**（除 `copy.*` 深层强类型，理由见下）：
- **占位符参数类型化**：`keys.ts` 的 `Placeholders`/`At`/`ParamsOf` 从 `en` 的模板字面量推出每个 key
  的参数表；`t()`/`translate()` 的尾参是条件元组——无占位符 `[]`（只允许 `{ app }` 覆盖），
  有占位符则必须传全且只能传这些。`@ts-expect-error` 用例锁住「类型放宽即失败」。
- **ESLint 禁令**：`no-restricted-imports` 禁止路由/组件直接 import `i18n/{en,zh}`、
  `core/{en,zh}`、`dictionaries`（i18n 自身、邮件服务端、测试除外）。聚合视图 `dictionaries`
  因此不能被页面代码误引，切片机制不会被"顺手 import"破坏。
- **不做**「深层组件只读 props 的强类型 copy」：480 处调用点改成逐层传 props 的收益远低于
  成本（且 `t()` 已经是强类型 key + 强类型参数，剩下唯一的弱点是"namespace 是否已挂载"，
  已由 `i18n.routes.node.test.ts` 覆盖）。同理不做 `copy.ns.key` 形式的迁移。

JSON island 兜底方案不需要——hydration 复用序列化 context，Playwright 实测无缺水、无 console error。

**状态：计划，未实施。** 参考同目录 `copy-on-demand.md`（来源项目的文案按需加载方案），
只移植其中的 **i18n 架构思想**，不搬它的业务（工具家族页、pSEO、93 个 chunk、六语言）。

---

## 0. 结论先说

| | 来源项目 | FlareStarter |
| --- | --- | --- |
| 规模 | 6 语言、93 个页面切片、1000+ key | 2 语言、419 key、18 个 namespace |
| 字典体积 | 每页白背 201 kB gz | entry 里 ~11–13 kB gz（约占 6–7%） |
| 主要病 | 漏挂载 → key 印到页面上，**持续一天** | key 打错/漏翻/SEO 文案硬编码，**永远静默** |
| 最大收益 | 减 45% JS | **把静默失败变成可失败的门禁** |

所以这个计划的重心不是"省流量"，而是把来源方案里的三件事移植过来：

1. **分层**：core（每页）/ 路由切片（按需）/ 组件文案（随组件）——声明和使用同源。
2. **路由声明**：切片的加载由路由自己的 `staticData.copy` 决定，不存在第二张"URL → 文案"表。
3. **失败必须响**：key 编译期可查、缺失 key 运行时可见、每类故障都有机器门禁。

**不换 i18n 库。** 约 480 处 `t('ns.key')` 的调用形态保留，只是把参数从 `string` 收紧成字面量联合。

---

## 1. 现状实测

| 项 | 现状 | 后果 |
| --- | --- | --- |
| 字典 | `en.ts` 18,275 B / `zh.ts` 17,752 B，419 keys，18 个 ns | 两份都在 entry chunk |
| 加载 | `locale.ts` 静态 `import` 两个语言 | `index-*.js` 604.9 kB raw / 194.5 kB gz，含 zh 字典（实测 grep 命中） |
| key 类型 | `Dict = Widen<typeof en>`，叶子全是 `string` | 无补全、无校验、拼错不报 |
| 缺失 key | `translate()` 静默返回 key 本身 | `locale.node.test.ts` 甚至把"回退 key"固化成预期 |
| 动态 key | 7 处模板字符串（`feedback.status.${s}` 等） | 只能靠人看 |
| 直读字典 | `auth/head.ts`、`changelog` head、`sponsor-panel.tsx`、`email/templates.ts` | 组件依赖"全量字典始终在" |
| 硬编码双语 | `locale === 'zh'` 共 14 文件 | 其中 4 个路由的 head 是 SEO 文案，与字典并行维护、会漂移 |
| 根 head | `__root.tsx` 的 title/description **永远英文** | `/zh` 页面 SEO 不本地化 |
| 并行文案系统 | `plans.ts` 的 `LocalizedText`、`order-summary.ts` 的 `/ 月` | 不由字典测试覆盖 |
| 现有测试 | i18n 相关只有 `locale.node.test.ts`（11 例机制测试） | 没有 parity / 占位符 / 用法 / 路由闭环 / DOM / 预算门禁 |

> `pnpm test` 当前全绿——这正是问题：现有测试看不见任何一类真实故障。

---

## 2. 目标架构

### 2.1 分层：按"谁读、多大、几种语言"分

| 层 | 是什么 | 存在形式 | 谁付 |
| --- | --- | --- | --- |
| **L0 core** | 站点 chrome（导航、footer、app/admin 外壳、按钮、通用词）+ **全部 `head()` SEO 文案** | `src/features/i18n/core/{en,zh}.ts`，静态 import | 每页（一次，零额外请求） |
| ~~L1 组内共享~~ | 本仓库没有值得独立成层的“组内壳词”：外壳文案合计 ~25 key，直接并进 core | — | — |
| **L2 page copy** | 一个页面/一组页面的正文（pricing、auth、admin、credits…） | `src/features/<feature>/i18n/{en,zh}.ts`，按路由声明后动态 import | 只有该路由 |
| **L3 component copy** | 交互后才出现、且跨路由共享的组件（WaitlistDialog 等） | 组件目录旁 `copy.ts`，`Record<Locale, …>` 随组件 chunk | 只有该组件 |
| **server** | 邮件模板等纯服务端文案 | `src/features/email/i18n/{en,zh}.ts`，只被 server 模块 import | 只有 worker |

**关键不变量（比来源文档更强）**：

> **`head()` 只读 core，页面切片只在 React 内读。**
> 因为 `head()` 不是 React，读不到 Provider；把 SEO 文案放进 core（约 10–15 key，两语言
> 不到 2 kB）就直接消灭了"head 执行时切片是否已挂载"这一整类顺序问题。
> 代价是 core 稍大，收益是不需要 JSON island、不需要模块级可变字典。

### 2.2 目录结构（copy 跟着 feature 走）

```
src/features/i18n/
  locale.ts          # Locale、isLocale、localizePath、negotiateLocale、interpolate
  keys.ts            # TranslationKey（从 core + slices 派生的字面量联合）
  core/en.ts zh.ts   # common / chrome / seo
  slices.ts          # CopyId、registry、loadCopy()（唯一的 id → import() 表）
  checks.ts          # 纯函数形式的门禁（供测试复用，可对坏输入自测）
  provider.tsx       # I18nProvider：t() + dict + locale
  lang-switch.tsx
src/features/billing/i18n/{en,zh}.ts
src/features/auth/i18n/{en,zh}.ts
src/features/credits/i18n/{en,zh}.ts
src/features/admin/i18n/{en,zh}.ts
src/features/sponsor/i18n/{en,zh}.ts
src/features/feedback/i18n/{en,zh}.ts
src/features/email/i18n/{en,zh}.ts        # server-only，不进 registry
src/features/i18n/slices/home/{en,zh}.ts  # 落地页段落（marketing 正文 + features + agent）
src/features/i18n/slices/account/{en,zh}.ts # app.* + storage.*（/app 页没有独立 feature）
src/features/i18n/slices/misc/{en,zh}.ts  # waitlist / changelog / legal
```

切片粒度按"页面组"而不是"namespace"：**10 个切片**（core + 9），新增语言 = 每个切片加一个
文件，registry 的 `Record<Locale, loader>` 会在编译期逼你补齐。

### 2.3 namespace 归属（切片之间不共享 namespace）

| 切片 | namespace | 路由 |
| --- | --- | --- |
| core | `common`、`chrome`、`seo` | 所有 locale 路由 |
| home | `marketing`（搬家 nav/footer 之后的 hero/features/agent/cta）、`features`、`agent` | `/` |
| billing | `billing` | `/pricing`、`/checkout` |
| auth | `auth` | 5 个 auth 页 |
| account | `app`、`storage` | `/app`、`/app/account`、`/app/pro` |
| credits | `credits` | `/app/credits`、`/admin/credits` |
| admin | `admin`、`rust` | `/admin/*` |
| feedback | `feedback` | `/app/feedback`、`/admin/feedback` |
| sponsor | `sponsor` | `/sponsor` |
| misc | `waitlist`、`changelog`、`legal` | `/waitlist`、`/changelog`、`/terms`、`/privacy` |

**共享 chrome 词必须搬家**：`app.dashboard`、`admin.navAdmin`、`billing.free/pro`、
`auth.logout`、`credits.nav`、`rust.navRust`、`marketing.nav*/footer*` 等约 25 个 key
现在被外壳组件读，必须**改名**迁进 core 的 `chrome`/`common`（不是留在原 namespace 里），
否则外壳在非对应路由上会缺词。
这一步让"每个 namespace 恰好属于一个切片"成立，`Dict = Core & Slices` 用简单交叉类型即可，
不需要运行时深合并，也不会出现"后挂载覆盖前者"的静默竞争。

`plans.ts` 的 `LocalizedText`（套餐名/摘要/权益）**保留**——它是配置面板，不是 UI 文案；
但 `order-summary.ts` 里 ad-hoc 的 `' / 月'` 要并回 `LocalizedText`。

### 2.4 路由声明 + 加载

```ts
// src/features/i18n/slices.ts
export const slices = {
  home:     { en: () => import('@/features/home/i18n/en'),     zh: () => import('@/features/home/i18n/zh') },
  billing:  { … }, auth: { … }, account: { … }, credits: { … },
  admin:    { … }, feedback: { … }, sponsor: { … }, misc: { … },
} satisfies Record<string, Record<Locale, () => Promise<unknown>>>
export type CopyId = keyof typeof slices
```

```ts
// src/routes/{-$locale}/route.tsx —— 唯一加载点
beforeLoad: async ({ params, matches }) => {
  const locale = resolveLocale(params)
  const ids = new Set<CopyId>()
  for (const m of matches) for (const id of m.staticData?.copy ?? []) ids.add(id)
  return { locale, copy: await loadCopy([...ids], locale) }
}
```

```ts
// 任意路由：一行纯数据，不产生 import
export const Route = createFileRoute('/{-$locale}/pricing')({
  staticData: { copy: ['billing'] },
  …
})
```

- `staticData` 是 augmentable 的空接口，本仓库装的 `@tanstack/router-core@1.171` 已在
  match 上写入 `staticData`，`beforeLoad` 的 `matches` 也能看到全部 lane match——已核对源码。
- 父路由声明会被子路由继承（`admin/route.tsx` 声明 `admin`，`/admin/users` 自动带上）。
- `defaultPreload: 'intent'` 已开：hover 预加载时 `beforeLoad` 就会拉切片，点击时已在缓存里。

### 2.5 首屏同步：用 `beforeLoad` context，不做 JSON island

来源文档用 `<script id="__copy">` 是因为它的客户端在 hydrate 前 `await` 拉文案。本仓库
可以更好：`beforeLoad` 的返回值会随 TanStack 的 dehydrated state 进入 HTML（`dehydratedMatch.b`），
hydrate 时直接恢复进 `match.context`，**不会重跑 beforeLoad、不会发网络请求**。已核对
`load-client.js` 的 hydration 路径：

```js
match.context = { ...parentContext, ...routeContext, ...committed[index] && dehydratedMatches[index].b }
```

于是 `LocaleLayout` 只需 `Route.useRouteContext()` 拿到 `copy`，首帧即可同步渲染。
不需要模块级可变字典、不需要 hydration snapshot、不需要转义 `</script>`。

两个已从源码确认的行为：hydration 不重跑 `beforeLoad`（直接用序列化的 `b`），而客户端
**每次 SPA 导航都会重跑** `contextualize` 里的 `beforeLoad`——正好让外壳路由在目标页切换时
重新按新页的 `staticData.copy` 装载切片；模块缓存使已加载过的切片不再发请求。

> **P1 开工前做 30 分钟 PoC**：确认首屏无 "pending beforeLoad"、切换语言后 `head()` 与
> 文案同时正确。若 PoC 失败，退到来源文档的 JSON island 方案（写进风险表，不影响其他阶段）。

### 2.6 缺 key 策略

- `t()` 参数类型是 `TranslationKey`：拼错 = **编译错误**（最强的门禁，零运行时成本）。
- 运行时兜底（动态 key、数据驱动的 key）：
  - 所有环境 `console.error('[i18n] missing key: <key>')`——保证 Playwright 的 console
    fixture 在 `vite preview`、生产构建下也能抓到。
  - `import.meta.env.DEV` 下 **直接 throw**，开发时第一眼就看到（决策点 D1）。
  - 返回 key 而不是 `''`：空串会渲染成无文字按钮，破坏无障碍，也会让 DOM 扫描失效。
- 现有"缺 key 回退 key"的测试用例改为断言 `console.error` 被调用。

### 2.7 与来源文档的差异（明确不做的事）

| 来源方案 | 本计划 | 原因 |
| --- | --- | --- |
| L3 六语言全带 | 两语言全带 | 2× 才 ~1–2 kB |
| `labels` 单一真相源（H1） | `seo` namespace 单一真相源 | 没有 pSEO 目录页 |
| SSR JSON island | `beforeLoad` context（等价且免费） | 已核对 hydration 源码 |
| `paths.ts` → `staticData.copy` | 同 | 本仓库没有 URL 表，是新增能力 |
| `pnpm budget:routes`（Playwright 实测） | 只做静态 manifest 预算 | 体积收益不足以养一条浏览器门禁 |
| P4 全量类型化 `copy.ns.key` | 只做 typed `t()` + L2 边界读取 `useDict()` | 约 480 处调用点，改造收益低于风险 |

---

## 3. 强验证矩阵

每行对应一个测试/门禁文件；**每条门禁都要有一条"故意喂坏数据必须失败"的自测**，
否则门禁本身会腐烂。

| # | 故障 | 谁挡 | 实现 | 阶段 |
| --- | --- | --- | --- | --- |
| 1 | key 拼错 / 改名漏改 | 编译期 | `TranslationKey` 字面量联合 | P0 |
| 2 | 某语言漏一条 / 多一条 | 测试 + 编译期 | 每切片 `zh: typeof en`，`checks.parity()` 遍历扁平 key 集 | P0 |
| 3 | 占位符不一致（`{n}` vs `{count}`） | 测试 | `checks.placeholders()` | P0 |
| 4 | 值等于 key 本身 / 空串 / 未翻译英文 | 测试 + 白名单 | `checks.suspicious()`（12 条允许：`Pro`、`git clone`、`i18n`…） | P0 |
| 5 | 用了不存在的 key（字面量） | 测试 | TS Program 扫 `t('…')` / `translate(_, '…')` | P0 |
| 6 | 动态 key 的取值域漂移 | 编译期 + 测试 | 把 `nameKey`/`reason`/`status` 收成 union；扫描模板前缀 | P0 |
| 7 | key 形文本上屏（来源项目的事故） | 运行时 + e2e | `console.error` + Playwright console fixture + DOM 白名单扫描 | P0 |
| 8 | 路由漏声明切片 / 多声明 | 测试 | 从路由文件走静态 import 图，收集用到的 namespace，与 `staticData.copy` 求差集 | P1 |
| 9 | 某页偷偷带全站文案 / entry 变大 | 静态预算 | `build.manifest` + `scripts/check-i18n-budget.ts` | P3 |
| 10 | 新写硬编码中文文案 | 测试（可选但推荐） | AST 扫 JSX 文本节点 + 字符串字面量里的 CJK，白名单 | P0 |
| 11 | `head()` 文案与页面文案漂移 | 测试 | `seo.*` 必须存在且非空；`head()` 里不允许出现双语字面量（第 10 条覆盖） | P1 |

**DOM 扫描的零误报做法**（沿用来源文档结论）：不要用宽泛的 `^[a-z][\w-]*(\.[\w-]+){2,}$`
（会打中域名、文件名、版本号）；用**从字典派生的 namespace 白名单前缀**：
`^(common|chrome|seo|home|billing|auth|account|credits|admin|feedback|sponsor|misc|waitlist|changelog|legal)\.[\w-]+(\.[\w-]+)+$`。

---

## 4. 分阶段

每阶段独立可发布、可回退。P0 不改文案内容、不改加载架构，只让错误可见。

### P0 — 验证地基（1–1.5 天）

1. **`keys.ts` + typed `t()`**
   - `export type TranslationKey = DotPaths<typeof en>`（`en` 保持 `as const`；`Dict` 仍是
     widen 后的结构类型，只用于 `zh` 的对齐）。
   - `DotPaths` **遇到数组就停**：`sponsor.tiers.*.perks` 是 `string[]`，只能经 `useDict()`
     读，不能生成 `…perks.0` 这种假 key。
   - 顺带处理未使用 key：`home.title`/`home.greeting` 目前只被测试引用，`email.*` 只被服务端读——
     前者删除（或列入白名单），后者在 P1 随 `features/email/i18n` 移出客户端字典。
   - `provider.tsx`：`t(key: TranslationKey, params?)`；`translate(dict, key: TranslationKey)`。
   - 保留内部 `lookup(dict, key: string)` 供缺 key 测试使用。
2. **收敛 7 处动态 key**：把 `sponsor.config.ts` 的 `nameKey: string`、`storage` 的
   `reason`、`feedback.status` 收成字面量 union；模板字面量 key 在 `TranslationKey` 下
   自动可检查。跑 `tsc` 修掉所有新暴露的拼写错误。
3. **缺 key 可观测**：`console.error` 全环境 + DEV throw（D1）；改掉"回退 key"的旧断言。
4. **`checks.ts` 纯函数 + `i18n.node.test.ts`**：parity、占位符、空值/key 形值、英文残留
   白名单、namespace 清单与切片归属一致。
5. **静态用法扫描 `i18n.usage.node.test.ts`**：用 `typescript` 的 Program/Printer 扫
   `src/**`，所有字面量 key 必须存在；模板字面量取前缀并断言前缀是合法 namespace；
   输出未使用的 key（先只报告，P1 后转成失败）。
6. **Playwright**：`e2e/fixtures/console.ts`（console.error/warning + pageerror 即失败），
   `e2e/i18n.spec.ts` 对 10 条代表路由 × 2 语言做 DOM 扫描 + `<title>`/`<html lang>` 断言。
7. （可选，建议做）**CJK 硬编码扫描**：JSX 文本节点和普通字符串里出现 CJK 且不在白名单 → 失败。

**验收**：人为把 `pricing` 的一个 key 改错名、把 zh 的一条漏掉、把一条文案写成 `PrIcIng.title`，
分别至少有 2 条门禁变红；正常代码全绿。

### P1 — 分层与切片（2–3 天）

1. **建 core**：`common`（通用词 + 套餐标签）、`chrome`（站点导航/footer/app shell/admin shell）、
   `seo`（每页 title/description）。把外壳组件读的 ~25 个 key 从页面 ns 迁进来。
2. **拆页面切片**：按 §2.3 建 9 个页面切片——有归属 feature 的放 `features/<feature>/i18n/`，
   没有的（home、account、misc）放 `src/features/i18n/slices/<id>/`；每个切片 `zh` 以自己
   的 en 为类型；`keys.ts` 的 `Dict` 改为 `Core & Home & Billing & …` 交叉类型（namespace 不相交）。
3. **registry + 加载**：`slices.ts` 的 `Record<CopyId, Record<Locale, loader>>`；
   `{-$locale}/route.tsx` 的 `beforeLoad` 按 `matches[].staticData.copy` 加载并返回
   `{ locale, copy }`；`I18nProvider` 改为接收 `dict = mergeDict(core[locale], copy)`；
   `useTranslation()` 额外暴露 `dict`，并加一个 `useDict()` 语义化别名（给 `sponsor-panel`
   这类要读 `string[]` 的组件）。
4. **给 ~25 条 locale 页面路由加 `staticData.copy`**（`admin/route.tsx` 声明 `admin`，
   `admin/credits` 追加 `credits`，`admin/feedback` 追加 `feedback`）。
5. **消灭 4 处硬编码 SEO + 修根 head**：`index`、`pricing`、`waitlist`、`sponsor`、`__root`；
   `auth/head.ts` 与 `changelog` head 改读 core；`__root` 的 title/description 按 locale 取
   （从 `matches` 取 locale param）。
6. **迁移 4 个直读字典的消费者**：`sponsor-panel` → `useDict()`；`email/templates` →
   `features/email/i18n`（server-only）；两个 head → core。
7. **删除** `dictionaries/{en,zh}.ts`；更新 `locale.node.test.ts`。
8. **路由闭环测试 `i18n.routes.node.test.ts`**：解析 `src/routes/{-$locale}/**`，走 import 图
   （跳过 `node_modules`、`*.server.ts`、Playwright、fumadocs），收集 `t('ns.…')` 的 ns，
   与"core ns + 祖先与自身的 staticData 切片 ns"比对；同时断言 registry 无死条目、
   每个 slice 的 `en`/`zh` 都存在。

**验收**：`/pricing` 首屏 HTML 的 dehydrated 数据里只有 core + billing；`zh` 页面
`<title>` 是中文；路由闭环测试在删掉某个 `staticData.copy` 时立刻失败；`pnpm typecheck` 绿。

### P2 — 首屏同步确认（0.5–1 天）

1. 30 分钟 PoC：冷启动 `/zh/pricing`，确认（a）首帧无 copy 相关 pending，
   （b）hydration 无 console 警告，（c）`LangSwitch` 切语言后文案与 `head()` 同时更新。
2. PoC 通过：删掉 `client` 侧任何"等字典"的逻辑，把这条写进 `i18n.mdx`；
   PoC 失败：落 JSON island（`__root` 渲染 `<script id="__copy">`，`getRouter()` 里同步安装），
   并把 `</script>`/`\u2028` 转义写进测试。
3. 记录基线：`pnpm build && vite preview` + Playwright 取 `performance.getEntriesByType('resource')`，
   给 `/`、`/pricing`、`/zh/pricing`、`/app` 四条路由留一份 `i18n-baseline.json`（只做趋势参考，不做门禁）。

### P3 — 预算与文档（0.5–1 天）

1. `vite.config.ts` 开 `build.manifest`；`scripts/check-i18n-budget.ts`（纯静态、毫秒级）：
   - entry 的静态 import 闭包不得包含任何 **page slice** 模块；
   - core 每语言 ≤ 30 kB raw；每个切片 ≤ 12 kB raw；
   - 客户端产物里不得出现 `email` 文案（server-only 泄漏检查）。
2. `package.json` 加 `"check": "pnpm typecheck && pnpm lint && pnpm test && pnpm budget"`，
   把 i18n 门禁纳入日常。
3. 文档：`AGENTS.md` 的 i18n 段（改成"新增文案/新增页面/新增语言"的操作手册），
   `src/content/docs/features/i18n.mdx`（分层表、`staticData.copy`、门禁清单、白名单规则），
   `CONTRIBUTING.md` 一句话链接过去。
4. 清理：`copy-on-demand.md` 顶部加一行"本仓库的落地版见 `i18n-plan.md`"。

### P4 —（可选，长期）类型化收敛

- 占位符参数类型化：`t('billing.altYearly', { amount, savings })` 缺参/多参编译期报错。
- L2 页面在 route/view 边界取一次强类型 `copy`，深层组件只读 props。
- ESLint：禁止在 `src/components`、`src/routes` 直接 `import` 任何 `i18n/{en,zh}` 文件；
  禁止已迁移 namespace 再走 `t()`（若最终决定迁移）。

**工作量**：P0 1–1.5d · P1 2–3d · P2 0.5–1d · P3 0.5–1d ≈ **4–6.5 天**；P4 另算。

### 4.5 变体：暂不上切片的“半步”方案

如果只想先把验证地基落地、不想同时改加载架构：

- P0 全做（typed key、缺 key 可观测、parity/占位符/用法/DOM 门禁）；
- 额外做两件小事：`seo` 抽进 core（修好 `/zh` 的 title/description），两语言字典改为
  **默认语言静态 + 其它语言动态 import**（`dictionaries` 改成 Promise 缓存）；
- 不做 `staticData`/registry/切片。

收益：entry 不再带 zh（省一半字典体积），验证门禁全保留；成本 **~1.5–2 天**。
代价：每页仍加载本语言的**全量**字典（约 6–7 kB gz），新增页面不会自动带上自己的文案，
下游语言/页面变多时仍要回头补 P1。

建议：**仍做 P1**——这个模板的价值在于给下游一份可照抄的架构；但可以先发 P0 让错误可见，
P1 紧随其后。

---

## 5. 关键决策（需要你拍板）

| # | 决策 | 建议 | 备选 |
| --- | --- | --- | --- |
| D1 | 开发环境缺 key 是否 throw | **throw**（`import.meta.env.DEV`），生产只 `console.error` | 全环境只 console.error |
| D2 | 切片放哪 | **跟随 feature**（`features/billing/i18n/`），无 feature 的放 `i18n/slices/misc` | 集中 `i18n/slices/*` |
| D3 | 共享 chrome 词 | **搬家到 core 的 `chrome`/`common`**，保证 namespace 不跨切片 | 运行时深合并切片 |
| D4 | SEO 文案 | **进 core `seo`**，`head()` 只读 core | 每页切片 + island |
| D5 | 首屏方案 | **`beforeLoad` context**（已核对源码） | JSON island |
| D6 | 是否做 CJK 硬编码扫描 | **做**（本仓库双语，误报率低） | 只靠 review |
| D7 | 是否做 Playwright 路由实测门禁 | **不做**，只留基线文件 | `pnpm budget:routes` |

---

## 6. 风险与回退

| 风险 | 处理 |
| --- | --- |
| `beforeLoad` 在 hydration 时重跑 → 首屏多一次 import 往返 | P2 的 PoC 先验证；失败退 JSON island（Phase 已预留） |
| 父路由 `beforeLoad` 看不到子路由 `staticData` | 已核对本版本 `load-client.js`：`matches` 是整条 lane；PoC 里再断言一次 |
| 拆 core/chrome 时漏迁被外壳读的 key | 路由闭环测试 + DOM 扫描覆盖全部路由；P1 分小批提交 |
| 切片导致 SPA 导航多一次 await | `defaultPreload: 'intent'` 已开；每切片 ≤ 12 kB；必要时把 `chrome` 之外的热门切片并入 core |
| 新语言 = 每个切片加文件，DX 变差 | registry 用 `Record<Locale, …>` 编译期强制；`i18n.mdx` 给 checklist；将来可做代码生成 |
| DEV throw 打断现有页面 | 先跑 usage 扫描把隐藏的坏 key 全清掉，再开 throw；严格模式做成构建期常量开关，需要时关掉 |
| 门禁本身腐烂 | 每条 `checks.*` 都有"喂坏数据必须失败"的单测 |

---

## 7. 完成时的四条不变量

1. **没有第二张表**：一个页面加载哪些文案，只由它自己的 `staticData.copy` 决定。
2. **key 打错编译不过**，key 缺失浏览器 console 必然有错，页面上不出现 key 形文本。
3. **每个 namespace 恰好属于一个切片**，每条文案在 `.en` 里有、在其它语言里也有，占位符一致。
4. **entry 不含页面文案**，页面文案随页面走；`head()` 只依赖 core，任何路由都能首帧同步渲染。
