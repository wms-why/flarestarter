/**
 * Architecture guardrails, enforced with the TypeScript compiler API.
 *
 * ESLint catches per-file rules (and `eslint.config.js` carries the same import
 * bans for fast feedback); this file catches the properties a linter cannot see:
 *
 *  1. `src/lib/**` never imports `src/features/**`. `lib` is the base layer —
 *     env parsing, brand, security headers — and `features` sits on top of it.
 *     The reverse edge is what turns `lib` into a module you cannot unit-test
 *     without the Worker runtime (and, for `env-validate`, what dragged
 *     `cloudflare:workers` into a pure function).
 *  2. `src/components/**` never imports `@/lib/env`. Client components must read
 *     feature switches from route loader data; `@/lib/env` re-exports
 *     `cloudflare:workers` and does not resolve in a browser.
 *  3. No hardcoded product name in `src/**`. Brand is configuration
 *     (`src/lib/brand.ts`); copy uses the `{app}` placeholder.
 *  4. No import cycles anywhere in `src/**`. The graph is acyclic; the guard
 *     exists so it stays that way (Phase 4 removed the last one, billing ↔
 *     credits, by moving the shared provider roster to `src/lib` and splitting
 *     the read-only subscription query out of `billing.server`).
 *
 * Follows the same shape as the `i18n.*.node.test.ts` gates: walk the real tree,
 * parse it, assert on the AST rather than on grep output.
 */
import { test, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// vitest runs from the project root; `import.meta.dirname` points at a virtual
// path in the node pool, so derive everything from cwd.
const ROOT = process.cwd()
const SRC = path.join(ROOT, 'src')

/** One import edge, resolved to a file in `src/`. */
interface Edge {
  from: string
  to: string
  specifier: string
  /** `import('…')` / `require('…')` rather than a static declaration. */
  dynamic: boolean
  /** `import type` / `export type` — erased at build time, so not a real edge. */
  typeOnly: boolean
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

const FILES = sourceFiles(SRC)

/** `src/…` with forward slashes, for readable assertions on every platform. */
function rel(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/')
}

/**
 * Turn a module specifier into a file under `src/`.
 *
 * Only the two aliases this repo uses are resolved (`@/…` and relative paths).
 * Anything else — `cloudflare:test`, `vitest`, npm packages — is not part of the
 * local graph and is ignored.
 */
function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
  let base: string
  if (specifier.startsWith('@/')) {
    base = path.join(SRC, specifier.slice('@/'.length))
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier)
  } else {
    return undefined
  }

  // Strip a `?raw` / `?url` query — Vite loads those as assets, not modules.
  const clean = base.split('?')[0]
  const candidates = [
    clean,
    `${clean}.ts`,
    `${clean}.tsx`,
    path.join(clean, 'index.ts'),
    path.join(clean, 'index.tsx'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
}

const sourceFileCache = new Map<string, ts.SourceFile>()

function parse(file: string): ts.SourceFile {
  const cached = sourceFileCache.get(file)
  if (cached) return cached
  const parsed = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  sourceFileCache.set(file, parsed)
  return parsed
}

/** True when an import/export clause introduces no runtime bindings. */
function isTypeOnlyClause(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause
    if (!clause) return false // side-effect import: a real runtime edge
    if (clause.isTypeOnly) return true
    // `import { type A } from '…'` — no value binding left.
    const named = clause.namedBindings
    if (named && ts.isNamedImports(named) && named.elements.length > 0) {
      return named.elements.every((element) => element.isTypeOnly)
    }
    return false
  }
  if (node.isTypeOnly) return true
  const named = node.exportClause
  if (named && ts.isNamedExports(named) && named.elements.length > 0) {
    return named.elements.every((element) => element.isTypeOnly)
  }
  return false
}

/** Every import/export edge out of one file, resolved. */
function edgesOf(file: string): Edge[] {
  const sf = parse(file)
  const edges: Edge[] = []

  const push = (specifier: string, dynamic: boolean, typeOnly: boolean) => {
    const to = resolveSpecifier(file, specifier)
    if (!to) return
    edges.push({ from: file, to, specifier, dynamic, typeOnly })
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, false, isTypeOnlyClause(node))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, false, isTypeOnlyClause(node))
    } else if (ts.isCallExpression(node)) {
      // `await import('…')` (transpiled to a CallExpression) and `require('…')`.
      const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      const first = node.arguments[0]
      if ((isImportCall || isRequire) && first && ts.isStringLiteral(first)) {
        push(first.text, true, false)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return edges
}

const EDGES = FILES.flatMap(edgesOf)
const EDGES_BY_FILE = new Map<string, Edge[]>()
for (const edge of EDGES) {
  const list = EDGES_BY_FILE.get(edge.from) ?? []
  list.push(edge)
  EDGES_BY_FILE.set(edge.from, list)
}

test('src/lib never imports src/features (static or dynamic)', () => {
  const violations = EDGES.filter(
    (edge) => rel(edge.from).startsWith('src/lib/') && rel(edge.to).startsWith('src/features/'),
  ).map((edge) => `${rel(edge.from)} → ${rel(edge.to)} (${edge.dynamic ? 'dynamic ' : ''}${edge.specifier})`)

  expect(
    violations,
    'lib is the base layer: features may import lib, never the other way round. ' +
      'Move the shared helper down into src/lib (and re-export it from the feature if callers need it).',
  ).toEqual([])
})

test('src/components never imports @/lib/env', () => {
  const violations = EDGES.filter(
    (edge) =>
      rel(edge.from).startsWith('src/components/') &&
      (rel(edge.to) === 'src/lib/env.ts' || edge.specifier.startsWith('@/lib/env')),
  ).map((edge) => `${rel(edge.from)} → ${edge.specifier}${edge.dynamic ? ' (dynamic)' : ''}`)

  expect(
    violations,
    '@/lib/env re-exports cloudflare:workers and cannot resolve in the browser. ' +
      'Read feature switches from rootRoute.useLoaderData() instead.',
  ).toEqual([])
})

test("no hardcoded 'FlareStarter' string literal in src/**", () => {
  /** Brand defaults live here; docs are prose, and tests assert on the default. */
  const ALLOWED = new Set(['src/lib/brand.ts'])
  const violations: string[] = []

  for (const file of FILES) {
    const name = rel(file)
    if (ALLOWED.has(name)) continue
    if (name.startsWith('src/content/')) continue
    if (/\.test\.tsx?$/.test(name)) continue

    const sf = parse(file)
    const visit = (node: ts.Node) => {
      // String literals *and* template pieces cover code; `JsxText` covers
      // `<span>FlareStarter</span>`, which is how a wordmark would really leak
      // in and what a literal-only scan would miss.
      const text = ts.isJsxText(node)
        ? node.text
        : ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddle(node) ||
            ts.isTemplateTail(node)
          ? node.text
          : undefined
      if (text !== undefined && text.includes('FlareStarter')) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${name}:${line + 1} ${JSON.stringify(text.trim())}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  expect(
    violations,
    'Brand is configuration: import APP_NAME / APP_LEGAL_NAME from @/lib/brand, ' +
      'and use the {app} placeholder in dictionary copy.',
  ).toEqual([])
})

test('no hand-written DDL anywhere in src/**', () => {
  // The schema has one source: `drizzle/*.sql`. Workers tests bootstrap with
  // `applyMigrations(env.DB)` (`src/db/test-db.ts`), which reads those files, so
  // a table written by hand in a test is by definition a second definition of
  // the schema — and every one of them drifted before this gate existed.
  const DDL = /\bCREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|TRIGGER|VIEW)\b/i
  const violations: string[] = []

  for (const file of FILES) {
    const name = rel(file)
    const sf = parse(file)
    const visit = (node: ts.Node) => {
      const text =
        ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined
      if (text !== undefined && DDL.test(text)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${name}:${line + 1} ${text.split('\n')[0].trim().slice(0, 60)}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  expect(
    violations,
    'Schema lives in apps/web/drizzle/*.sql. In a test use `applyMigrations(env.DB)`; ' +
      'in app code use Drizzle — never a literal CREATE statement.',
  ).toEqual([])
})

/**
 * Every server fn a file exports, plus the middleware it declares.
 *
 * A server fn is a network endpoint. Hiding its route is not a boundary, so each
 * one has to carry its own gate — and "remember to call assertAdmin() first" is a
 * convention, not a guarantee. Declaring the gate in `.middleware([...])` makes it
 * visible in the AST, which is what this scan relies on.
 */
interface ServerFnGates {
  name: string
  /** Middleware names in declaration order (`adminMiddleware`, `requireFeature`, …). */
  middlewares: string[]
  /** Flag ids passed to `requireFeature(...)`, in the same order. */
  features: (string | undefined)[]
}

/** Unwind a `createServerFn(...).validator(…).middleware([…]).handler(…)` chain. */
function gatesOf(initializer: ts.Expression): ServerFnGates | undefined {
  const links: { name: string; args: readonly ts.Expression[] }[] = []
  let current: ts.Expression = initializer

  while (ts.isCallExpression(current)) {
    const callee = current.expression
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
      links.push({ name: callee.name.text, args: current.arguments })
      current = callee.expression
      continue
    }
    // The base of the chain must be the framework factory.
    if (ts.isIdentifier(callee) && callee.text === 'createServerFn') {
      break
    }
    return undefined
  }
  if (links.length === 0) return undefined

  const middlewares: string[] = []
  const features: (string | undefined)[] = []
  for (const link of links.reverse()) {
    if (link.name !== 'middleware') continue
    const list = link.args[0]
    if (!list || !ts.isArrayLiteralExpression(list)) continue
    for (const element of list.elements) {
      if (ts.isIdentifier(element)) {
        middlewares.push(element.text)
        features.push(undefined)
      } else if (ts.isCallExpression(element) && ts.isIdentifier(element.expression)) {
        middlewares.push(element.expression.text)
        const flag = element.arguments[0]
        features.push(flag && ts.isStringLiteral(flag) ? flag.text : undefined)
      }
    }
  }
  return { name: '', middlewares, features }
}

function serverFnsIn(file: string): ServerFnGates[] {
  const sf = parse(file)
  const out: ServerFnGates[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      const exported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false
      if (exported) {
        for (const declaration of node.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
          const gates = gatesOf(declaration.initializer)
          if (gates) out.push({ ...gates, name: declaration.name.text })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

const ADMIN_GATED = [
  'src/features/admin/',
  'src/features/rust/',
  // Credits admin surface: admin *and* the credits switch.
  'src/features/credits/admin.serverfn.ts',
]

function isAdminGatedFile(file: string): boolean {
  const name = rel(file)
  return ADMIN_GATED.some((prefix) => (prefix.endsWith('/') ? name.startsWith(prefix) : name === prefix))
}

test('every admin/rust server fn declares adminMiddleware first', () => {
  const problems: string[] = []
  let checked = 0

  for (const file of FILES.filter(isAdminGatedFile)) {
    for (const fn of serverFnsIn(file)) {
      checked++
      const where = `${rel(file)} → ${fn.name}`
      if (!fn.middlewares.includes('adminMiddleware')) {
        problems.push(`${where}: no adminMiddleware in .middleware([…])`)
        continue
      }
      const adminIndex = fn.middlewares.indexOf('adminMiddleware')
      const featureIndex = fn.middlewares.indexOf('requireFeature')
      if (featureIndex !== -1 && featureIndex < adminIndex) {
        // The other order answers "feature off" to a non-admin, which tells them
        // the feature exists on this deployment.
        problems.push(`${where}: requireFeature runs before adminMiddleware`)
      }
    }
  }

  expect(checked, 'the scan must actually find the admin server fns').toBeGreaterThan(0)
  expect(
    problems,
    'Admin and Rust server fns are network endpoints: declare ' +
      '.middleware([adminMiddleware, …]) on each one (admin gate first).',
  ).toEqual([])
})

test("every credits server fn declares requireFeature('credits')", () => {
  const problems: string[] = []
  let checked = 0

  for (const file of FILES.filter((f) => rel(f).startsWith('src/features/credits/'))) {
    for (const fn of serverFnsIn(file)) {
      checked++
      const index = fn.middlewares.indexOf('requireFeature')
      if (index === -1 || fn.features[index] !== 'credits') {
        problems.push(`${rel(file)} → ${fn.name}: missing requireFeature('credits')`)
      }
    }
  }

  expect(checked, 'the scan must actually find the credits server fns').toBeGreaterThan(0)
  expect(
    problems,
    'A credits server fn is reachable directly: it must declare ' +
      ".middleware([requireFeature('credits')]) so a switched-off feature answers 404.",
  ).toEqual([])
})

test('the boot payload never reads the admin-only Rust switch', () => {
  // `RUST_CORE_ENABLED` is information: it says the deployment runs a long-lived
  // process behind a tunnel. It must travel only through `AdminFlags`, which the
  // boot payload fills after checking `ADMIN_EMAILS` — never a direct env read
  // with no gate in front of it.
  const BANNED = ['RUST_CORE_ENABLED', 'isRustEnabled', 'assertRustEnabled']
  const violations: string[] = []

  for (const file of FILES.filter((f) => rel(f).startsWith('src/server/'))) {
    const sf = parse(file)
    const visit = (node: ts.Node) => {
      const text =
        ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
          ? node.text
          : ts.isIdentifier(node)
            ? node.text
            : undefined
      if (text !== undefined && BANNED.includes(text)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push(`${rel(file)}:${line + 1} ${text}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  expect(
    violations,
    'Admin-only flags must be resolved through resolveAdminFlags() behind an admin ' +
      'gate, and never alongside the public flags in a boot payload.',
  ).toEqual([])
})

/**
 * Cycles that are known and scheduled for removal.
 *
 * Empty, and it must stay that way: the whole static import graph of `src/**`
 * is acyclic. The allowlist mechanism is kept (rather than asserting directly)
 * so a future exception has to be written down, with every member of the
 * strongly-connected component enumerated — it cannot quietly cover a *new*
 * cycle that happens to touch the same directories.
 */
const ALLOWED_CYCLES: readonly (readonly string[])[] = []

test('the static import graph has no cycles outside the allowlist', () => {
  // Type-only imports are erased, and dynamic imports are evaluated at call time
  // — neither can create a module-initialisation cycle.
  const runtimeImports = new Map<string, string[]>()
  for (const edge of EDGES) {
    if (edge.typeOnly || edge.dynamic) continue
    const list = runtimeImports.get(edge.from) ?? []
    if (!list.includes(edge.to)) list.push(edge.to)
    runtimeImports.set(edge.from, list)
  }

  // Tarjan's SCC algorithm, iterative so a deep chain cannot blow the stack.
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []
  let counter = 0

  for (const root of FILES) {
    if (index.has(root)) continue
    const work: { node: string; child: number }[] = [{ node: root, child: 0 }]
    index.set(root, counter)
    low.set(root, counter)
    counter++
    stack.push(root)
    onStack.add(root)

    while (work.length > 0) {
      const frame = work[work.length - 1]
      const children = runtimeImports.get(frame.node) ?? []

      if (frame.child < children.length) {
        const next = children[frame.child++]
        if (!index.has(next)) {
          index.set(next, counter)
          low.set(next, counter)
          counter++
          stack.push(next)
          onStack.add(next)
          work.push({ node: next, child: 0 })
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!))
        }
        continue
      }

      // All children done: close this frame and propagate `low` upward.
      work.pop()
      const parent = work[work.length - 1]
      if (parent) {
        low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!))
      }

      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = []
        let member: string
        do {
          member = stack.pop()!
          onStack.delete(member)
          component.push(member)
        } while (member !== frame.node)

        const selfLoop = component.length === 1 && (runtimeImports.get(frame.node) ?? []).includes(frame.node)
        if (component.length > 1 || selfLoop) cycles.push(component)
      }
    }
  }

  const unexpected = cycles
    .filter(
      (component) =>
        !ALLOWED_CYCLES.some((allowed) =>
          component.every((file) => allowed.some((dir) => rel(file).startsWith(dir))),
        ),
    )
    .map((component) => component.map(rel).sort().join('\n    ↔ '))

  expect(
    unexpected,
    'A new import cycle was introduced. Break it by moving the shared piece into ' +
      'src/lib, or by injecting one side instead of importing it.',
  ).toEqual([])
})
