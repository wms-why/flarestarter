#!/usr/bin/env node
/**
 * i18n 体积门禁：页面文案必须随页面走，不能回到 entry。
 *
 * 读两份构建产物（需要先 `pnpm build`）：
 *   - `dist/client/.vite/manifest.json` —— chunk 的 import 图（找 entry 闭包）；
 *   - `dist/client/.vite/i18n-modules.json` —— 由 `vite.config.ts` 的
 *     `i18nModuleManifest` 插件在 `generateBundle` 写出，记录每个 chunk 真实包含
 *     的 i18n 模块（含静态内联进别的 chunk 的模块）。
 *
 * 检查项：
 *   1. 每个注册语言的 `core/<locale>.ts` 都必须出现在某个客户端 chunk 里（不能在
 *      某次重构里被静默丢掉），且所在 chunk ≤ 30 kB；
 *   2. entry 的静态 import 闭包里不得出现任何页面切片字典（含内联模块）；
 *   3. 服务端邮件文案不得出现在任何客户端 chunk 里；
 *   4. 每个切片所在 chunk ≤ 12 kB。
 *
 * 纯静态、毫秒级。单独一条命令（`pnpm budget`）：它需要 `dist/`，所以不在
 * `pnpm check`（typecheck + lint + test）里——门禁顺序是先 `pnpm build` 再 `pnpm budget`。
 */
import fs from 'node:fs'
import path from 'node:path'

const DIST = path.resolve('dist/client')
const MANIFEST = path.join(DIST, '.vite/manifest.json')
const MODULES = path.join(DIST, '.vite/i18n-modules.json')

for (const [file, label] of [
  [MANIFEST, 'manifest.json'],
  [MODULES, 'i18n-modules.json'],
]) {
  if (!fs.existsSync(file)) {
    console.error(`[i18n-budget] 缺少 dist/client/.vite/${label} —— 先跑 pnpm build`)
    process.exit(1)
  }
}

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'))
const moduleManifest = JSON.parse(fs.readFileSync(MODULES, 'utf8'))
const chunks = moduleManifest.chunks ?? {}
const entries = Object.entries(manifest)
const size = (file) => fs.statSync(path.join(DIST, file)).size
const kb = (n) => `${(n / 1024).toFixed(1)} kB`

/** 语言码从源码派生，不写死 en|zh —— 加语言时门禁自动跟上。 */
function readLocales() {
  const source = fs.readFileSync(path.resolve('src/features/i18n/locale.ts'), 'utf8')
  const match = /locales\s*=\s*\[([^\]]+)\]/.exec(source)
  if (!match) return ['en', 'zh']
  return [...match[1].matchAll(/['"]([a-z]{2}(?:-[A-Z]{2})?)['"]/g)].map((m) => m[1])
}
const locales = readLocales()
const LOCALE_CODE = '[a-z]{2}(?:-[A-Z]{2})?'
const CORE_RE = new RegExp(`(?:^|/)features/i18n/core/(${locales.join('|')})\\.ts$`)
const SLICE_RE = new RegExp(
  `(?:^|/)features/i18n/slices/[^/]+/${LOCALE_CODE}\\.ts$|(?:^|/)features/(?!email/)[^/]+/i18n/${LOCALE_CODE}\\.ts$`,
)
const EMAIL_RE = new RegExp(`(?:^|/)features/email/i18n/${LOCALE_CODE}\\.ts$`)
const CORE_MAX = 30 * 1024
const SLICE_MAX = 12 * 1024

const problems = []

/** chunk 文件 → 该 chunk 里命中的 i18n 模块。 */
const modulesOf = (file) => chunks[file]?.modules ?? []

// 1) entry 的静态 import 闭包：manifest 给图，i18n-modules.json 给每个 chunk 的真实模块。
const entryKey = entries.find(([, v]) => v.isEntry)?.[0]
if (!entryKey) problems.push('找不到 entry chunk')
const closure = new Set()
const walk = (key) => {
  if (closure.has(key)) return
  closure.add(key)
  for (const dep of manifest[key]?.imports ?? []) walk(dep)
}
if (entryKey) walk(entryKey)
for (const key of closure) {
  for (const mod of modulesOf(manifest[key]?.file)) {
    if (SLICE_RE.test(mod)) problems.push(`entry 静态包含页面切片字典：${mod}（chunk ${key}）`)
    // core 也必须是按语言动态加载的：否则英文读者要下载中文的 chrome/SEO 文案。
    if (CORE_RE.test(mod)) problems.push(`core 进了 entry 静态闭包（应按语言动态加载）：${mod}（chunk ${key}）`)
  }
}

// 2) core：每个语言都必须有，且所在 chunk ≤ 30 kB。
for (const locale of locales) {
  const module = `src/features/i18n/core/${locale}.ts`
  const owners = Object.entries(chunks).filter(([, chunk]) => chunk.modules.includes(module))
  if (owners.length === 0) {
    problems.push(`core 缺失：${module} 没有出现在任何客户端 chunk 里`)
    continue
  }
  for (const [file, chunk] of owners) {
    if (chunk.bytes > CORE_MAX) problems.push(`core 过大：${module}（chunk ${file}）${kb(chunk.bytes)} > 30 kB`)
  }
}

// 3) 切片体积 + 4) 邮件文案不得进客户端。
const rows = []
for (const [file, chunk] of Object.entries(chunks)) {
  for (const mod of chunk.modules) {
    if (EMAIL_RE.test(mod)) problems.push(`服务端邮件文案进了客户端：${mod}（chunk ${file}）`)
    if (SLICE_RE.test(mod)) {
      rows.push(`${kb(chunk.bytes).padStart(8)}  ${mod}  (${path.basename(file)})`)
      if (chunk.bytes > SLICE_MAX) problems.push(`切片过大：${mod}（chunk ${file}）${kb(chunk.bytes)} > 12 kB`)
    }
    if (CORE_RE.test(mod)) rows.push(`${kb(chunk.bytes).padStart(8)}  ${mod}  (${path.basename(file)})`)
  }
}

// 打印实际体积，便于观察趋势
console.log([...new Set(rows)].sort().join('\n'))

if (problems.length) {
  console.error(`\n[i18n-budget] ${problems.length} 个问题：\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  process.exit(1)
}
console.log('\n[i18n-budget] ok')
