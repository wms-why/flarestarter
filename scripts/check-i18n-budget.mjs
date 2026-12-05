#!/usr/bin/env node
/**
 * i18n 体积门禁：页面文案必须随页面走，不能回到 entry。
 *
 * 读 `dist/client/.vite/manifest.json`（需要先 `pnpm build`）：
 *   1. entry 的静态 import 闭包里不得出现任何页面切片字典；
 *   2. core 每个语言 ≤ 30 kB、每个切片 ≤ 12 kB（raw，远高于现状，只拦事故）；
 *   3. 服务端邮件文案不得出现在任何客户端 chunk 里。
 *
 * 纯静态、毫秒级。单独一条命令（`pnpm budget`）：它需要 `dist/`，所以不在
 * `pnpm check`（typecheck + lint + test）里——门禁顺序是先 `pnpm build` 再 `pnpm budget`。
 */
import fs from 'node:fs'
import path from 'node:path'

const DIST = path.resolve('dist/client')
const MANIFEST = path.join(DIST, '.vite/manifest.json')

if (!fs.existsSync(MANIFEST)) {
  console.error('[i18n-budget] 缺少 dist/client/.vite/manifest.json —— 先跑 pnpm build')
  process.exit(1)
}

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'))
const entries = Object.entries(manifest)
const size = (file) => fs.statSync(path.join(DIST, file)).size
const kb = (n) => `${(n / 1024).toFixed(1)} kB`

const SLICE_RE = /(?:features\/i18n\/slices\/[^/]+\/(?:en|zh)\.ts|features\/[a-z0-9-]+\/i18n\/(?:en|zh)\.ts)$/
const CORE_RE = /features\/i18n\/core\/(?:en|zh)\.ts$/
const EMAIL_RE = /features\/email\/i18n\/(?:en|zh)\.ts$/
const CORE_MAX = 30 * 1024
const SLICE_MAX = 12 * 1024

const problems = []

// 1) entry 闭包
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
  if (SLICE_RE.test(key)) problems.push(`entry 静态包含页面切片字典：${key}`)
}

// 2) 体积
for (const [key, chunk] of entries) {
  if (!chunk.file) continue
  const bytes = size(chunk.file)
  if (CORE_RE.test(key) && bytes > CORE_MAX) problems.push(`core 过大：${key} ${kb(bytes)} > 30 kB`)
  if (SLICE_RE.test(key) && bytes > SLICE_MAX) problems.push(`切片过大：${key} ${kb(bytes)} > 12 kB`)
  if (EMAIL_RE.test(key)) problems.push(`服务端邮件文案进了客户端：${key}`)
}

// 3) 打印实际体积，便于观察趋势
const rows = entries
  .filter(([key]) => CORE_RE.test(key) || SLICE_RE.test(key))
  .map(([key, chunk]) => `${kb(size(chunk.file)).padStart(8)}  ${key}`)
  .sort()
console.log(rows.join('\n'))

if (problems.length) {
  console.error(`\n[i18n-budget] ${problems.length} 个问题：\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  process.exit(1)
}
console.log('\n[i18n-budget] ok')
