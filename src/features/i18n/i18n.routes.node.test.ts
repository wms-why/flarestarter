import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { en } from './dictionaries/en'
import { flatten, namespaces } from './checks'
import { copyLoaders, type CopyId } from './slices'

/**
 * 路由闭环：每个路由用到的 namespace，必须由它自己或祖先的 `staticData.copy`
 * 声明（或属于 core）。这条测试替代了「靠人记得在页面上加 copy」。
 */

const ROOT = process.cwd()
const LOCALE_ROOT = path.join(ROOT, 'src/routes/{-$locale}')

/** namespace → 切片（core 常驻，不参与声明）。加切片时同步这里。 */
const SLICE_NAMESPACES: Record<CopyId, readonly string[]> = {
  home: ['marketing', 'features', 'agent'],
  account: ['app', 'storage'],
  misc: ['waitlist', 'legal', 'changelog'],
  auth: ['auth'],
  billing: ['billing'],
  credits: ['credits'],
  admin: ['admin', 'rust'],
  sponsor: ['sponsor'],
  feedback: ['feedback'],
}

const CORE_NAMESPACES = new Set(['common', 'chrome', 'errors', 'seo'])
/** 只在服务端渲染，不进客户端切片表。 */
const SERVER_NAMESPACES = new Set(['email'])
const NS_TO_SLICE = new Map<string, CopyId>()
for (const [slice, list] of Object.entries(SLICE_NAMESPACES)) {
  for (const ns of list) NS_TO_SLICE.set(ns, slice as CopyId)
}

/** 真实存在的 key（含数组下标形式，只用来做前缀匹配）。 */
const ALL_KEYS = flatten(en).map((e) => e.key)
const NS_SET = new Set(namespaces(en))

test('切片表覆盖全部 namespace，且一个 namespace 只属于一个切片', () => {
  const mapped = [...NS_TO_SLICE.keys(), ...CORE_NAMESPACES, ...SERVER_NAMESPACES].sort()
  expect(mapped).toEqual(namespaces(en))
  expect(mapped.length).toBe(new Set(mapped).size)
  expect(Object.keys(SLICE_NAMESPACES).sort()).toEqual([...Object.keys(copyLoaders)].sort())
})

function resolveImport(from: string, spec: string): string | null {
  let base: string
  if (spec.startsWith('@/')) base = path.join(ROOT, 'src', spec.slice(2))
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec)
  else return null
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = base + ext
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

/**
 * 一次解析拿到两件事：静态 import 的 specifier，以及这个文件用到的 namespace。
 *
 * namespace 这边除了 `t('ns.…')`（下面两条正则还负责抓**不存在**的 key）之外，还有两种
 * 字面量正则看不见的用法，它们同样让页面需要某个切片：
 *
 *   - key 存在表里再传给 `t()`：`{ title: 'marketing.feature1Title' }`、`LEDGER_KIND_I18N`；
 *   - `useDict()` 的对象读取：`dict.sponsor.tiers…`（以及 `const { sponsor } = dict`）。
 *
 * 只认**真实存在**的 key：`'credits.purchased'` 这种同名事件名、注释里的
 * `auth.api.listUsers` 都不会把切片要求带偏（注释本来就不在 AST 里）。
 *
 * import 这边只走**运行时**边：`import type` / `export type` 会被擦除，跟着它们走进
 * `keys.ts → dictionaries/en.ts → 所有切片` 只会造出幻影依赖。
 */
function scanSource(file: string, src: string): { imports: string[]; ns: Set<string> } {
  const imports: string[] = []
  const ns = new Set<string>()
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (statement.importClause?.isTypeOnly) continue
      if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        imports.push(statement.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue
      if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        imports.push(statement.moduleSpecifier.text)
      }
    }
  }

  /** 字面量本身是 key，或它的前缀能对上至少一条 key（`storage.${reason}` 的 head）。 */
  const note = (text: string) => {
    const dot = text.indexOf('.')
    if (dot <= 0) return
    const name = text.slice(0, dot)
    if (!NS_SET.has(name)) return
    if (ALL_KEYS.some((k) => k.startsWith(text))) ns.add(name)
  }

  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) note(node.text)
    else if (ts.isTemplateHead(node)) note(node.text)
    else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'dict' &&
      NS_SET.has(node.name.text)
    ) {
      ns.add(node.name.text)
    } else if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === 'dict' &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name
        if (ts.isIdentifier(key) && NS_SET.has(key.text)) ns.add(key.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { imports, ns }
}

/** 从某个路由文件出发，收集它（及它 import 的客户端模块）用到的 namespace。 */
function usedNamespaces(entry: string): { ns: Set<string>; files: string[] } {
  const seen = new Set<string>()
  const ns = new Set<string>()
  const files: string[] = []
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    if (/\.(server|node)\.ts$|\.test\.tsx?$|\.workers\.test\.ts$/.test(file)) continue
    if (file !== entry && file.startsWith(path.join(ROOT, 'src/routes'))) continue
    files.push(file)
    const src = fs.readFileSync(file, 'utf8')
    const { imports, ns: found } = scanSource(file, src)
    for (const spec of imports) {
      const next = resolveImport(file, spec)
      if (next) queue.push(next)
    }
    for (const m of src.matchAll(/\bt\(\s*[`'"]([a-z]+)\./g)) ns.add(m[1])
    for (const m of src.matchAll(/\b(?:lookup|translate)\(\s*[^,]+,\s*[`'"]([a-z]+)\./g)) ns.add(m[1])
    for (const n of found) ns.add(n)
  }
  return { ns, files }
}

interface RouteInfo {
  file: string
  relative: string
  /** 本文件自己声明的切片 */
  own: Set<CopyId>
  /** 自己 + 祖先布局声明的切片 */
  declared: Set<CopyId>
  used: Set<string>
}

/**
 * 用 TypeScript AST 读 `staticData: { copy: [...] }`，而不是正则。
 * 正则会被注释、换行、字符串里的方括号骗到；AST 只看真正的对象字面量。
 */
function copyIdsFrom(file: string): CopyId[] {
  const src = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const out: CopyId[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'staticData' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== 'copy') continue
        if (!ts.isArrayLiteralExpression(prop.initializer)) continue
        for (const element of prop.initializer.elements) {
          if (ts.isStringLiteral(element)) out.push(element.text as CopyId)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

function declaredFor(file: string): Set<CopyId> {
  const out = new Set<CopyId>()
  let dir = path.dirname(file)
  const stop = path.dirname(LOCALE_ROOT)
  while (dir.startsWith(LOCALE_ROOT) && dir !== stop) {
    const layout = path.join(dir, 'route.tsx')
    if (fs.existsSync(layout)) {
      for (const id of copyIdsFrom(layout)) out.add(id)
    }
    dir = path.dirname(dir)
  }
  return out
}

function routes(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) routes(full, out)
    else if (entry.name.endsWith('.tsx') && entry.name !== 'route.tsx') out.push(full)
  }
  return out
}

const ROUTES: RouteInfo[] = routes(LOCALE_ROOT).map((file) => {
  const relative = path.relative(LOCALE_ROOT, file)
  // 走整条祖先链（locale 布局 → admin/route → 页面自己），不再对 admin 做特判：
  // 任意深度的嵌套 route.tsx 声明都会被收集。
  const declared = declaredFor(file)
  // 页面自己也声明的 copy
  const own = new Set<CopyId>(copyIdsFrom(file))
  for (const id of own) declared.add(id)
  return { file, relative, own, declared, used: usedNamespaces(file).ns }
})

test('每个路由用到的 namespace 都在 staticData.copy 里声明了', () => {
  const problems: string[] = []
  for (const route of ROUTES) {
    const needed = [...route.used].filter((ns) => !CORE_NAMESPACES.has(ns))
    for (const ns of needed) {
      const slice = NS_TO_SLICE.get(ns)
      if (!slice) {
        problems.push(`${route.relative}: namespace "${ns}" 不属于任何切片`)
        continue
      }
      if (!route.declared.has(slice)) {
        problems.push(`${route.relative}: 用了 ${ns}.，但没声明 copy: ['${slice}']`)
      }
    }
  }
  expect(problems).toEqual([])
})

test('声明的切片都被真正用到了（防复制粘贴多声明）', () => {
  const problems: string[] = []
  for (const route of ROUTES) {
    const needed = new Set(
      [...route.used].filter((ns) => !CORE_NAMESPACES.has(ns)).map((ns) => NS_TO_SLICE.get(ns)),
    )
    // 只看本文件自己的声明：祖先布局（admin/route、locale/route）常驻的切片
    // 不要求每个子路由都用到。
    for (const slice of route.own) {
      if (!needed.has(slice)) {
        problems.push(`${route.relative}: 声明了 ${slice}，但链路里没有任何 ${SLICE_NAMESPACES[slice].join('/')}. 文案`)
      }
    }
  }
  expect(problems).toEqual([])
})
