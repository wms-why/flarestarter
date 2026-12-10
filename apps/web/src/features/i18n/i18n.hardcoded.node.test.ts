import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

/**
 * 硬编码中文扫描：双语站点里，界面文案必须来自字典。
 *
 * 只扫**代码结构**里的中文（字符串字面量、模板字面量、JSX 文本），注释天然不算。
 * 三类合法的中文被排除：
 *   1. 开发期诊断（`throw new Error('…')` / `console.*`）——不是给用户看的；
 *   2. 语言切换器里的「中文」——它就是语言名本身；
 *   3. 文档站（`features/docs`）——内容只有中文，独立于站点 i18n。
 */

const ROOT = process.cwd()
const CJK = /[\u4e00-\u9fff]/

const SKIP_FILES = new Set([
  'src/features/i18n/lang-switch.tsx',
  // 套餐配置自带 `{ en, zh }`（LocalizableText）：它是 fork 时要改的**配置**，
  // 不是散落各处的界面文案。两种语言的一致性由 plans.node.test.ts + i18n.node.test.ts 校验。
  'src/features/billing/plans.config.ts',
  'src/features/credits/credit-packs.ts',
])

function files(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      files(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** 诊断/日志/字典 key 不是界面文案，跳过。 */
function isDiagnostic(node: ts.Node): boolean {
  let cur: ts.Node = node
  while (cur.parent) {
    const parent = cur.parent
    if (ts.isThrowStatement(parent)) return true
    if (
      ts.isCallExpression(parent) &&
      ts.isPropertyAccessExpression(parent.expression) &&
      ts.isIdentifier(parent.expression.expression) &&
      parent.expression.expression.text === 'console'
    ) {
      return true
    }
    if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
      if (['t', 'tRich', 'translate', 'lookup'].includes(parent.expression.text)) return true
      if (['Error', 'TypeError'].includes(parent.expression.text)) return true
    }
    cur = parent
  }
  return false
}

function hits(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const out: string[] = []
  const record = (node: ts.Node, value: string) => {
    if (!CJK.test(value) || isDiagnostic(node)) return
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    const rel = path.relative(ROOT, file)
    out.push(`${rel}:${line} ${JSON.stringify(value.slice(0, 60))}`)
  }
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) record(node, node.text)
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      record(node, node.text)
    }
    if (ts.isJsxText(node)) record(node, node.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

test('界面代码里没有硬编码中文（文案必须进字典）', () => {
  const found = files(path.join(ROOT, 'src'))
    .filter((f) => {
      const rel = path.relative(ROOT, f)
      if (SKIP_FILES.has(rel)) return false
      if (rel.startsWith('src/features/docs/')) return false
      // 字典切片/核心（`*/i18n/*`、`features/i18n/*`）本来就是文案本体
      if (rel.split('/').includes('i18n')) return false
      return true
    })
    .flatMap(hits)
  expect(found).toEqual([])
})
