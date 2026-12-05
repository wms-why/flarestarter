import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { en } from './dictionaries/en'
import { flatten } from './checks'

/**
 * 静态扫描 `t('…')` / `translate(dict, '…')` 的 key 是否真实存在。
 *
 * 类型系统已经能挡住**字面量** key 的拼写错误（`TranslationKey` 联合），这个测试
 * 补的是类型系统管不到的两种情况：
 *   1. 模板字面量 key（`t(\`storage.${reason}\`)`）——类型上能过，但值域可能漂移；
 *   2. 测试里的 `as TranslationKey` 断言、以及任何绕开类型层的动态 key。
 *
 * key 是点路径；数组叶子（`sponsor.tiers.*.perks[0]`）不是合法 key，`t()` 用不到。
 */

// vitest 从项目根运行；不要用 import.meta.dirname（在 node 池里指向被转换后的虚拟路径）
const ROOT = process.cwd()

/** 故意使用不存在 key 的文件（测试缺 key 行为本身）。 */
const RELAXED_FILES = new Set(['src/features/i18n/locale.node.test.ts'])

const KEYS = flatten(en)
  .map((e) => e.key)
  .filter((k) => !k.includes('['))
const KEY_SET = new Set(KEYS)

interface Usage {
  file: string
  line: number
  key: string
  dynamic: boolean
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      sourceFiles(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** 收集文件里所有 `t('…')` / `translate(_, '…')` 的字面量与模板 key。 */
function collect(file: string): { usages: Usage[]; referenced: Set<string> } {
  const text = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const usages: Usage[] = []
  /** 已知 key 的字面量出现在任何位置都算「被引用」——feature 列表、状态映射表
   *  （`{ title: 'marketing.feature1Title' }`、`LEDGER_KIND_I18N`）都不会经过 `t()`。 */
  const referenced = new Set<string>()

  const record = (node: ts.Node, arg: ts.Expression | undefined) => {
    if (!arg) return
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      usages.push({ file, line, key: arg.text, dynamic: false })
      return
    }
    if (ts.isTemplateExpression(arg)) {
      const head = arg.head.text
      const tail = arg.templateSpans.length
        ? arg.templateSpans[arg.templateSpans.length - 1].literal.text
        : ''
      usages.push({ file, line, key: `${head}*${tail}`, dynamic: true })
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (KEY_SET.has(node.text)) referenced.add(node.text)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isIdentifier(callee) ? callee.text : undefined
      if (name === 't' || name === 'tRich') record(node, node.arguments[0])
      // translate(dict, key, params?) / lookup(dict, key)；dict 是第一个参数
      if (name === 'translate' || name === 'lookup') record(node, node.arguments[1])
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { usages, referenced }
}

const FILES = sourceFiles(path.join(ROOT, 'src'))
const SCANNED = FILES.filter((f) => !RELAXED_FILES.has(path.relative(ROOT, f))).map(collect)
const USAGES = SCANNED.flatMap((s) => s.usages)
const REFERENCED = new Set(SCANNED.flatMap((s) => [...s.referenced]))

test('所有字面量 key 都存在于字典', () => {
  const missing = USAGES.filter((u) => !u.dynamic && !KEY_SET.has(u.key))
  expect(
    missing.map((u) => `${path.relative(ROOT, u.file)}:${u.line} → ${u.key}`),
  ).toEqual([])
})

test('模板字面量 key 的每个可静态确定的前后缀都至少匹配一条文案', () => {
  const bad: string[] = []
  for (const u of USAGES.filter((u) => u.dynamic)) {
    const [head, tail] = u.key.split('*')
    const match = KEYS.some((k) => k.startsWith(head) && k.endsWith(tail))
    if (!match) bad.push(`${path.relative(ROOT, u.file)}:${u.line} → ${u.key}`)
  }
  expect(bad).toEqual([])
})

test('扫描确实覆盖了全部调用点（回归：扫描器自身失效会静默放行）', () => {
  // 数量下限只防止「解析器坏了 → 0 个调用点 → 全绿」。真实数量见输出。
  expect(USAGES.length).toBeGreaterThan(300)
})

// `email.*` 走对象读取（`dict.email.verify`），`seo.*` 走 core/pages.ts 的类型化属性访问，
// `errors.*` 走 404/错误页的对象读取——都不经过 `t()`，静态扫描看不到。其余任何未被
// 引用的 key 都视为死文案：加文案不加调用点，是会被遗忘的。
const UNUSED_ALLOWED = (key: string) =>
  key.startsWith('email.') || key.startsWith('seo.') || key.startsWith('errors.')

test('没有死文案（email.* 按对象读取，允许）', () => {
  const used = new Set<string>(REFERENCED)
  for (const u of USAGES) {
    if (!u.dynamic) {
      used.add(u.key)
      continue
    }
    const [head, tail] = u.key.split('*')
    for (const k of KEYS) if (k.startsWith(head) && k.endsWith(tail)) used.add(k)
  }
  const unused = KEYS.filter((k) => !used.has(k) && !UNUSED_ALLOWED(k))
  expect(unused).toEqual([])
})
