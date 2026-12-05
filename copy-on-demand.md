# 文案按需加载：把"漏挂载"变成不可能

**状态：本仓库已落地，落地版见 [`i18n-plan.md`](./i18n-plan.md)；本文保留原始方案与来源项目的事故复盘。**

起点是一次真实事故：`previews.upload.*` 的文案在 66 个工具页上渲染成了 key 本身
（`previews.upload.previewButton`），持续了一天多。原因不是文案写错，而是**"哪段文案该挂载"
由一张 URL 表决定，"哪段文案被渲染"由组件决定，两者之间没有任何机器可检查的联系**。

这份方案要做三件事：消除 URL 表与组件读取之间的漂移；把每页 200 kB 的无关文案和 93 个
冗余 chunk 拿掉；去掉"首屏必须先等客户端异步拉完文案才能 hydrate 交互"的串行阻塞。

---

## 1. 实测基线

测法（可复现）：`vite preview` 起当前 `dist`，Playwright 冷上下文打开页面，取
`performance.getEntriesByType('resource')` 里的 `.js`，逐个重新拉取并用 gzip 计算体积
（`vite preview` 不压缩，`encodedBodySize` 是原始字节，所以本地重算）。

| 路由 | 请求数 | JS（gzip） |
| --- | --- | --- |
| `/` | 189 | 496 kB |
| `/pricing` | 186 | 495 kB |
| `/tools-local` | 182 | 490 kB |
| `/tools/compress-image` | **227** | **553 kB** |
| `/tools/ai-inpaint` | 224 | 526 kB |
| `/tools/image-preview` | 214 | 513 kB |

`/tools/compress-image` 的 553 kB 按来源拆：

| 来源 | 文件数 | gzip |
| --- | --- | --- |
| per-page copy（`*-en-*.js`，即 `directory` 切片） | **93** | **201 kB** |
| 其余（路由代码、配置、lang-switch、auth、dist…） | 128 | 163 kB |
| entry + vendors | 3 | 159 kB |
| pSEO strip copy（`copy.en.convert` / `copy.en.compress`） | 2 | 24 kB |
| core 字典 | 1 | 5 kB |

两个结论：

1. **一页工具页要下载全站 93 个页面的完整文案**。虽然 footer 早已精简为 4 列精选链接（二十余个），
   但 header 菜单、footer 精选链接以及工具页各自的 sibling/twin 链接都在读取目标页面的 H1，而 H1
   只存在于各页的完整 copy 里；因为每个家族页面都按单页拆分 chunk，把 `directory` 挂进 chrome
   就变成了每页 201 kB / 93 个请求的固定成本。
2. 这些请求发生在 `client.tsx` 的 `await` 里，**hydration 之前**。也就是说：一个工具页在
   200 多个请求完成之前不可能可交互。

## 2. 诊断

| # | 结构性问题 | 后果 |
| --- | --- | --- |
| A | 挂载是 `slices/paths.ts` 的 URL→slice id 表；渲染是组件里的 `t('ns.key')` | 表可以漏、可以过时；漏了不报错 |
| B | chrome 挂了 `['directory', 'tools']` 来满足跨页 H1 和公共工具壳词 | 每页白背 93 个 chunk / 201 kB gz，且掩盖了大量跨 slice 隐性依赖 |
| C | `translate()` 查不到时静默返回 key 本身，且 `t()` 的参数是无约束字符串 | 漏挂载的**输出是看起来像文案的文本**，SSR 正确、hydration 不报（子树只在交互后出现），所有现有测试都看不见 |

此外，在拆掉 `chrome = ['directory', 'tools']` 之前必须先看清它掩盖的 **4 类隐性跨切片依赖**
（否则拿掉 `directory` 和 `tools` 后页面会直接运行时崩溃或大面积丢文案）：

1. **各家族的 sibling / twin 链接直接读目标页 `.h1`**：`local-view.tsx`、`batch-view.tsx`（含跨家族的 `twinHeading`）、`batch-ai-page.tsx`、`ai-view.tsx`、`family-view.tsx`、`fade` 的 `RelatedTools`。缺切片时不是回退 key，而是直接 `TypeError`。
2. **Batch 页控件跨读源家族 `*.tool`**：`batch-local-controls.tsx` 读 `local.tool.*`、`batch-family-controls.tsx` 调 `familyToolCopy()` 读 `exact/scene/convert/creative.tool`、`batch-fade-controls.tsx` 读 `fade.tool.*`、`batch-ai-page.tsx` 读 `ai.tool`；但 `paths.ts` 里 batch 页目前只声明了 `batch:<id>`。
3. **`/tools/image-resizer` 与 `/tools/image-converter` 跨读 `local.tool.*`**：`resize-convert-tool.tsx` 有 30 处 `t('local.tool.*')`，而两页目前只声明了 `tools`（和 `pseo`）。
4. **`tools` 切片不只含 resizer/converter 正文**：`dictionaries/<locale>/tools.ts` 里的 `tools.common.*`、`tools.relatedTitle`、`tools.breadcrumbLabel`、`tools.faqTitle`、`tools.handoff.*`、`tools.pipelineLink.*`、`tools.errors.*` 被 25+ 个组件使用，`app-shell.tsx` 也读了 `tools.nav`。

现有守卫为什么没挡住 `previews.upload` 事故：`slices.node.test.ts` 验的是分区（core + 全部 slice = 整本字典）
和"路由解析到的 slice 存在"，不验"渲染用到的 key 是否已挂载"；`ssr-routes.spec.ts` 用 HTTP
取 HTML，worker 上六语言全挂载，永远是对的；responsive sweep 只断言布局和 console；Playwright
的 console fixture 能抓 hydration mismatch，但 `UploadPreviewAction` 被 `resultIsCurrent && file`
门住，SSR 里根本不存在，没有 mismatch 可抓。

## 3. 目标模型：按作用域分层，声明与使用同源

四条规则，取代"URL 表 + 静默字符串 key"：

- **R1** 交互后才出现的轻量共享组件（L3）直接 `import` 自己的六语言 `copy.ts` 并读 `copy[locale]`——挂在静态 import 上，物理上不可能"读到了但没加载"。
- **R2** 页面级文案（L2）的切片 id 由路由自己通过轻量 `staticData: { copy }` 声明（family route helper 复用已有 `pageId`），不再维护第二张 `paths.ts` URL 表，也不把动态 `import()` 写进 100+ 路由文件的 `beforeLoad` 以免污染 entry chunk。
- **R3** 跨页标题统一走单一真相源 `labels`（直接并入 `core.ts`，零额外请求），取代散落的 `target-words*.ts` 与 chrome 里的 `directory`。
- **R4** 首屏所需的 L2 文案随 SSR payload（JSON island）下发，客户端同步安装后直接 hydrate，不再在 `client.tsx` 里按路径猜并等待网络往返。

四层文案，按"谁读、多大、几种语言"分：

| 层 | 是什么 | 存在形式 | 体积 | 谁付 |
| --- | --- | --- | --- | --- |
| L0 `core`（含 `labels`） | 站点 chrome（导航、按钮、错误、auth、控制台外壳、`tools.nav`）+ 全站每页一个 H1（`labels`） | 现有 `dictionaries/<locale>/core.ts` 合并 `labels.ts`（统一替代 `target-words*.ts`） | ~5 kB/locale gz（raw ~20–32 kB，远低于 100 kB 预算） | 每页（一次加载，零额外请求，换掉 201 kB） |
| L1 共享工具壳 `toolsShared` | 工具页公共交互词（`tools.common.*`、`relatedTitle`、`breadcrumbLabel`、`handoff.*`、`errors.*`） | 从原 `tools` 切片拆分出的独立切片 | ~3 kB/locale | 只有工具页（非工具营销/计费/法律页不付） |
| L2 page copy | 一个页面自己的文案（`local:compress`、`batch:crop` + 源家族 `shared`、`tools:resizer`、`pseo:*`…） | 现有 per-page、per-locale 模块；路由用 `staticData.copy` 声明，SSR 走 island，SPA 导航由 `/{-$locale}/route.tsx` 的 `beforeLoad` 挂载 | 2–20 kB | 只有该页 |
| L3 component copy | 交互才出现的共享组件（`UploadPreviewAction` 等） | **组件目录里的 `copy.ts`，六语言全带**，组件本身通过 `React.lazy` 封装导出 | ≤3 kB/locale 才允许 | 只有组件 chunk，且在 `lazy()` 触发后 |

**L0 为什么直接合入 `labels` 而不是做独立切片**：`labels` 仅 ~2–3 kB/locale 且全站每一页（header、footer、sibling/twin 链接）都要读。做成独立 slice 反而让每个纯 core 页（如 `/login`、404）多一次"拉 `slices/<locale>` 表 + 拉 `labels` chunk"的串行请求；直接并入 `core.ts` 既零额外请求，也能顺手淘汰目前在 entry 里静态打包 5 种语言的 `target-words.ts`。

**L3 为什么六语言全带**：一个 ~2 kB 的组件文案 × 6 ≈ 12 kB raw（gzip 更小），只在用户真正触发交互、lazy 组件出现时下载。换来的是**同步可读（`uploadCopy[locale]`）、无需 provider、无需注册表**——组件文件旁边就是它的文案，漏挂载在物理上不存在。超过 3 kB/locale 的组件改走"per-locale 动态 import + Suspense + skeleton"，并在文档里写明理由。

**L2 为什么仍按"单语言 + 路由声明"**：页面文案 6× 是真实成本（`compress` 页 ~6 kB → 36 kB），且页面天然知道自己是谁、语言从 URL 来。由路由 `staticData.copy` 声明 id，既没有第二张 `paths.ts` 可漂移，也不会把几百条动态 `import()` 塞进 `routeTree.gen.ts` 拖垮 entry chunk。

一个不变量总结这套模型：

> L3 组件读到的就是它静态 import 的模块，L2 页面读到的由同页路由 `staticData.copy` 声明并经静态测试闭环；
> 剩下的失败模式只剩"某个语言少写了一条"，由 `Record<Locale, …>` 与 `dictionary-parity.node.test.ts` 拦住。

## 4. 分阶段

每阶段独立可发布、可测、可回退。**预算门禁（P3）安排在类型化迁移（P4）之前**，先锁死 P0–P2 的性能与稳定性收益，再按需分批推进 P4。

### P0 — 止血（0.5–1 天）

1. **`UploadPreviewAction` 改内置懒加载 + L3 文案**：
   - 在 `upload-preview-action.tsx` 导出层统一封装 `React.lazy()` + `<Suspense fallback={null}>`（参考 `tool-search-context.tsx`），避免 5 处调用点（`local-tool`、`batch-tool`、`family-tool`、`live-export-tool`、`standalone-preview-tool`）各自重复样板。
   - 文案迁到组件目录下的 `src/features/previews/components/copy.ts`（六语言，`Record<Locale, …>`），组件内直接读 `uploadCopy[locale]`。
   - 同步迁移 `standalone-preview-tool.tsx` 中的 `t('previews.upload.privacyNote')`，改读同一份共享文案（避免删掉 `upload` 切片后 `/tools/image-preview` 缺句）。
2. **删掉 `upload` 切片**：移除 `slices/{en,zh,ru,fr,es,zh-hant}.ts` 里的 `upload` 条目、`paths.ts` 里三处 `'upload'` 与临时热修测试。
3. **`translate()` 缺 key 可观测（但不吞错导致测试失明）**：
   - 查不到 key（连英文 fallback 也缺失）时，**在所有环境（含 `vite preview` 生产构建）统一打 `console.error`**，确保 Playwright 的 `e2e/fixtures/console.ts` 在任何构建模式下都能立刻拦住。
   - 不在生产环境盲目改返回空串 `""`（空串会让 `<Button>` 变成无文字空按钮、破坏无障碍，且会让下方 DOM 兜底测试在 `vite preview` 下抓不到漏挂载）。若补充调用浏览器全局 `reportError`，需加 `typeof reportError === 'function'` 守卫，并明确前端未装 `@sentry/react`，仅作本地错误通道而非线上告警依赖。
4. **responsive sweep 加零误报 DOM 兜底**：
   - 不用宽泛正则 `^[a-z][\w-]*(\.[\w-]+){2,}$`（会误伤域名 `api.finalimg.com`、文件名 `photo.min.jpg`、版本号 `v1.6.0`）。
   - 改为从 `Object.keys(en)` 动态生成**已知字典顶级 namespace 白名单前缀**（`^(common|errors|previews|local|batch|ai|tools|billing|...)\.[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)+$`），任何可见文本命中即失败。

验收：`/tools/compress-image` 上传一张图 → 按钮与提示正常显示本地化文案；`/tools/image-preview` 隐私说明正常；sweep 绿；`upload` 切片不存在。

### P1 — 统一 `labels`、拆 `tools`、解耦隐性依赖，拿掉每页 93 个 chunk（3–4 天）

1. **统一 `target-words` → `labels`，直接合入 `core.ts`**：
   - 将 `src/features/tools/i18n/target-words*.ts` 扩展为全站唯一的 per-locale `dictionaries/<locale>/labels.ts`（`Record<PageId, string>`，覆盖 `local`、`batch`、`ai`、`fade`、`exact`、`scene`、`convert`、`creative`、`pseo`、`id-card`、legacy tools 等全部页面），直接并入 `core.ts`。
   - 不在各家族 config 上重复新增第二份 `label` 字符串字段；逐步消除 `target-words.ts` 对 5 种语言的静态全量打包。
2. **全量迁移跨页 H1 读取点到 `labels`**（补齐所有被 `directory` 掩盖的消费方）：
   - Header 菜单、Footer 4 列精选链接。
   - pSEO strip：chip 文案读 `labels`，把 `PseoLinkStrip` 的 4 句标题/导语拆成轻量模块；**从非 `compress` 的 8 个 local 页彻底摘掉 24 kB `pseo` 切片**，`/tools/compress-image` 与 `/tools/image-converter` 也不再背整套 pSEO 正文；`/convert/*`、`/compress/*` 的 parent link 改读 `labels`，不再借挂 `tools` / `local:compress`。
   - `/tools/batch`（`BatchHub` 只读 `h1Key` 不读描述，改读 `labels` 后不再需要 `directory`）。
   - **全部工具页的 sibling / twin 链接**：`local-view.tsx`、`batch-view.tsx`（含 `twinHeading`）、`batch-ai-page.tsx`、`ai-view.tsx`、`family-view.tsx`、`fade` 的 `RelatedTools`。
3. **显式补齐跨 slice 的工具控件依赖**：
   - `batch:*` 切片（`LocalBatchControls`、`FamilyBatchControls`、`FadeBatchControls`、`AiBatchRouteView`）显式带上对应源家族的 `shared`（`*.tool`，不含其它页面的 `pages`）。
   - `/tools/image-resizer`、`/tools/image-converter` 显式带上 `local:tool`（或将 `ResizeConvertTool` 复用的 30 处 `local.tool.*` 归并到 `toolsShared`）。
4. **拆分 `tools` 切片**：
   - `tools.nav` 进 `core.ts`（供 `app-shell.tsx` 使用）。
   - `tools.common.*`、`tools.relatedTitle`、`tools.breadcrumbLabel`、`tools.faqTitle`、`tools.handoff.*`、`tools.pipelineLink.*`、`tools.errors.*` 拆为 `toolsShared` 切片，仅工具页挂载。
   - `tools:resizer`、`tools:converter` 仅留两页正文。
5. **`directory` 退出 chrome**：
   - `paths.ts` 的 `chromeSlices()` 清空（`labels` 已在 `core.ts` 中）。
   - `directory` 仅保留给 `/`、`/tools-local`、`/tools-ai` 以及用户打开时懒加载的 ⌘K（`ToolSearchDialog` 需要 `description` 做展示和检索，继续按需拉取）。
6. **一致性门禁**：`labels.node.test.ts` 全量断言每条 `label` 必须等于同页 copy 的 `h1`（全 6 语言），并与 `dictionary-parity.node.test.ts`、`anchor-text.node.test.ts` 共用同一份 `labels` 真相源。

> **可选加餐 P1.5（强烈推荐，+0.5–1 天）**：`/`、`/tools-local`、`/tools-ai` 和 ⌘K 实际上也只需要每页的 `{ h1, summary }`（不含 93 个页面的 FAQ/howTo/privacy 全文）。如果顺手产出一张 ~6–8 kB/locale 的 `index-cards.<locale>.ts` 替代 `directory`，连首页、索引页和 ⌘K 也能把 93 个 chunk 压成 1 个，彻底消灭 `directory` 切片，同时让 P2 的 SSR island 没有任何大体积例外。

预期：`/tools/compress-image` 553 kB → **~305–330 kB gz**（摘掉 `directory` + `pseo`），227 → **~125 请求**；`/pricing` 495 → **~295 kB gz**；若做 P1.5，`/` 和 `/tools-local` 也同步降 ~190 kB gz / −92 请求。

### P2 — copy 随 SSR payload，删 `paths.ts`（1.5–2 天）

1. **路由声明用纯数据 `staticData.copy`，绝不污染 entry chunk**：
   - 每个路由（或 family route helper）通过 TanStack Router 的 `staticData: { copy: ['local:compress', 'toolsShared'] }` 声明依赖，独立页面在路由文件里写一行 `staticData: { copy: ['billing'] }`。
   - **不在 100+ 路由文件的 `beforeLoad` 里直接写动态 `import()`**（路由文件会被 `routeTree.gen.ts` 打进 entry chunk），而是继续由 `/{-$locale}/route.tsx` 的单个 `beforeLoad` 从 matched routes 读取 `staticData.copy`，统一调用懒加载的 `slices/<locale>.ts`。
   - 这样客户端 SPA 导航与语言切换（`LangSwitch` → `router.navigate`）都在 `beforeLoad` 完成目标语言切片挂载，保证路由 `head()` 同步读 `dictionaries[locale]` 时数据已就绪。
2. **SSR JSON island 随 HTML 下发**：
   - 根路由 `__root.tsx` 在 SSR 时通过 `useMatches()` 收集当前页声明的 `staticData.copy`，从 worker 已全量挂载的 `dictionaries` / `pageCopy` 提取对应分支，渲染 `<script type="application/json" id="__copy">`（不引入 per-request 挂载状态）。
   - **安全转义**：序列化必须将 `<` 转义为 `\u003c`（并转义 `\u2028`/`\u2029`），防止文案含 `</script>` 破坏 HTML。
   - **Hydration 一致性**：`client.tsx` 在 `hydrateRoot` 之前同步读取 `#__copy` 的原始文本、安装到客户端字典并缓存该原始字符串（删除 `client.tsx` 里的 `await` 与 `loadPageSlices` / `sliceIdsForPath` 引用）；客户端渲染 `<script id="__copy">` 时复现该初始快照（或通过服务端脚本注入），确保初次 hydrate 零 mismatch、后续 SPA 导航不重复序列化。
   - **体积守卫**：若未实施 P1.5，显式禁止 `directory`（或原始字节超阈值的切片）进入 HTML island，防止首页/索引页 HTML 体积暴涨拖慢 TTFB。
3. **删除 `paths.ts`**：整份删除 190 行 URL 表；`slices.node.test.ts` 改为校验每条已发布路由的 `staticData.copy` 均为有效切片 id，且与该路由渲染树实际读取的 namespace 一致。

PoC 前置检查（15 分钟）：在 TanStack Start + Cloudflare Workers 下验证 `useMatches()` 读取 `staticData`、`<script id="__copy">` hydration 零 warning、以及 `LangSwitch` 切语言后 `head()` 标题正确。

预期：首屏去掉 `client.tsx` 的 `await` 串行往返（entry → table chunk → slice chunks），可交互时间提前；`paths.ts` 消失。

### P3 — 预算与生成式一致性门禁（0.5–1 天）

1. **`pnpm budget` 保持纯静态、毫秒级（不引入 Playwright）**：
   - 扩充 `scripts/check-bundle-budget.ts`（继续只读 `dist/client/.vite/manifest.json`）：除现有 `entry`、`localeCore`（含 `labels`）外，新增静态依赖图断言——**非索引路由的 chunk 依赖不得命中 `directory`**。
   - 保持 `pnpm check` 无浏览器依赖、不拖慢日常开发与 worktree 验证。
2. **独立路由实测脚本 `pnpm budget:routes`**：
   - 新增 `scripts/measure-routes.ts`：用本文第 1 节的冷上下文 Playwright 测法跑固定 6 条代表路由，输出 `{ req, gzip }` 并与 `scripts/budget-routes.json` 对比；作为独立命令或 E2E 门禁执行，不塞进 `pnpm budget`。
3. **文档与技能同步**：更新 `AGENTS.md` 的 i18n 段、`.agents/skills/add-image-tool/SKILL.md`、`.agents/skills/add-locale/SKILL.md`、`docs/chunk-split-todo.md`（标记被本文件取代）。

### P4 — 类型化，逐步退场 `t('ns.key')`（3–5 天，长期分批）

约 1099 处 `t('<ns>.')`、21 个 namespace，优先级低于 P0–P3，可按风险顺序长期分批迁移：`previews` → `local`/`batch` → `ai` → `admin` → 其余。

按 L3 与 L2 两种加载形态分别设计读取 API（避免无法在运行时工作的纯类型泛型 `useCopy<T>()`）：

```ts
// 1) L3 共享组件（≤3 kB/locale，六语言随 lazy 组件打包）
// 零 Hook、零注册表，编译期与运行时同时保证不会漏挂载
import { uploadCopy } from './copy'
const { locale } = useTranslation()
const copy = uploadCopy[locale]
copy.previewButton

// 2) L2 页面切片（单语言按需挂载）
// 方式 A（推荐，延续 LocalRouteView / BatchRouteView / AiRouteView 现有模式）：
// 在 route/view 边界取一次强类型 copy，经 props 或页面级 typed Context 下传
// 方式 B（需在深层组件直接读时）：传入显式运行时 namespace key
const copy = useNamespaceCopy('billing') // 返回强类型 BillingCopy，由 staticData.copy 测试保证已挂载
copy.metaTitle
```

1. L3 组件各自维护 `Record<Locale, CopyShape>`（`CopyShape = typeof copy.en`）；L2 切片维持 per-locale 文件并通过强类型映射表暴露。
2. 迁移完成的 namespace 从 `Dict` 摘除，`t()` 最终只服务 `core`；ESLint `no-restricted-syntax` 禁止再写 `t('<已迁移 ns>.')`。
3. 迁移完成后同步清理 `dictionaries/<locale>/index.ts` 与相关 parity 测试，核心字典体积进一步收敛。

### 阶段与数字汇总

| 阶段 | `/tools/compress-image` 请求数 | `/tools/compress-image` gzip | 备注 |
| --- | --- | --- | --- |
| 现在 | 227 | 553 kB | 基线 |
| P0 | 227 | ~552 kB | 止血、消除 `upload` 切片、补齐检测 |
| P1 | ~125 | ~305–330 kB | 主要收益（拿掉 `directory` 与无关 `pseo`） |
| P2 | ~120 | ~300–320 kB | 去掉首屏串行往返、`paths.ts` 消失 |
| P3 | ~120 | ~300–320 kB | 静态 + 路由级预算门禁锁死战果 |
| P4 | ~115 | ~290–305 kB | `t()` 收敛至 `core`，编译期类型兜底 |

## 5. 关键决策与取舍

**不换 i18n 库。** 问题不在翻译库：`react-intl` / `i18next` 同样要"先加载再读"，也要
一份"哪个页面需要哪个 namespace"的声明，体积更大、SSR 集成更深。要换的是"声明在哪"。

**保留 core + 切片的传输形态。** chunk 粒度已经是对的（一个页面一个 chunk）；坏的是选择
逻辑（URL 表）、chrome 背了 `directory`、以及查不到 key 时静默吞错。

**`labels` 并入 `core.ts` 且统一 `target-words`。** 全站每页必读且仅 2–3 kB/locale，不值得为它多一次 slice table 往返，也不应同时维护 `target-words` 和 `labels` 两套 H1 映射。

**copy 走 SSR island 而不是客户端再取一次。** 页面文案本来就在 HTML 里出现过，gzip 对重复文本压缩率极高，下发一份小 JSON 的实际带宽增量极小，换来首屏零串行等待；但大体积索引切片（如未拆分的 `directory`）不得进 island。

**L3 的 6× 是刻意的，但有硬上限。** 只有"交互才出现、体积 ≤3 kB/locale、通过 `lazy()` 加载"的组件适用；超出的走 per-locale + Suspense，写进文档，避免这条规则被滥用。

**labels 与 copy h1 必须一字不差。** 否则导航、footer、sibling/twin 链接文字会和目标页标题漂移，破坏站点的"锚点即标题"规则。用测试钉死，不靠 review。

**`pnpm budget` 与 Playwright 路由实测分层。** 静态 manifest 检查留在 `pnpm budget`（进 `pnpm check`），浏览器实测放独立 `pnpm budget:routes`，不破坏日常门禁的速度和离线可用性。

## 6. 防回归矩阵

| 故障 | 现在谁挡 | 之后谁挡 |
| --- | --- | --- |
| 漏挂载 L3 交互组件文案 | 没有人（SSR 不渲染交互态） | L3 物理静态 import + `copy[locale]` |
| 漏声明 L2 页面/跨家族控件切片 | `slices.node.test.ts` 只验存在性 | 路由 `staticData.copy` + 生成式一致性测试 + `translate()` 全环境 `console.error` |
| 文案漏写某个语言 | `dictionary-parity.node.test.ts` | 同左 + `Record<Locale, X>` 编译期检查 |
| key 印到页面上 | 没有人 | `translate()` `console.error`（进 console fixture）+ sweep 顶级 namespace 白名单 DOM 兜底 |
| 某页偷偷带上全站文案 | 没有人 | `pnpm budget` manifest 依赖检查 + `pnpm budget:routes` 实测预算 |
| `labels` 与目标页 `h1` 漂移 | `target-words` 仅覆盖部分家族 | `labels.node.test.ts` 全量 6 语言比对 |

## 7. 风险与回退

| 风险 | 处理 |
| --- | --- |
| P1 移除 `directory`/`tools` 引发隐性跨切片报错 | 实施前已盘点并纳入 sibling/twin、`batch:*` 源家族 `*.tool`、`resize-convert`、`toolsShared`；分批提交并跑工具家族 Playwright specs |
| SSR island 的 HTML 注入或 hydration mismatch | `JSON.stringify` 转义 `<`/`\u2028`/`\u2029`；客户端缓存 `#__copy` 初始快照；P2 前先做 15 分钟 PoC 验证零 console warning |
| `directory` 塞进 island 导致首页 HTML 暴涨 | 设 island 大小上限 / 排除 `directory`（或先完成 P1.5 `index-cards`） |
| 路由 `beforeLoad` 把动态 `import()` 拖进 entry | 只在路由放纯数据 `staticData.copy`，由 `/{-$locale}/route.tsx` 统一加载，并由 `pnpm budget` 的 entry 预算兜底 |
| 6× 组件文案被滥用 | ESLint + review：`lazy()` 组件且 ≤3 kB/locale 才允许 |
| P4 的 1099 处迁移量大 | 按 namespace 分批，每批独立可发布；`t()` 与类型化并存期间不破坏任何页面 |

## 8. 工作量

P0 0.5–1 天 · P1 3–4 天（含 P1.5 `index-cards` +0.5–1 天） · P2 1.5–2 天 · P3 0.5–1 天 · P4 3–5 天（长期分批）。
**总计 8.5–13 天**；其中 **P0–P3（约 5.5–8 天）** 即可拿满约 −40%~45% gzip、−45% 请求的体积收益，消除事故类并用门禁锁死防回归。
