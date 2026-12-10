/**
 * `db:*` 脚本的库名解析器。
 *
 * 为什么不让脚本里直接写库名：下游 fork 后会把 `flarestarter-db*` 换成本产品的
 * 名字，如果库名散落在 5 条 npm script 里（还要拼 `-prod` 后缀），
 * 每次同步上游都会冲突，而且改漏一条就会默默迁移错库。
 *
 * 为什么不用 `npm_package_config_db_name` 插值：npm 的 script 变量在 Windows 上
 * 行为不稳，而且目标库名还取决于 `--env`（本地 / production 是两个不同的
 * D1 库）。所以改为从 `wrangler.jsonc` 读**实际**配置的库名——那才是唯一真源。
 *
 * 用法（被 package.json 的 db:* 脚本调用）：
 *   node scripts/db-name.mjs                       → 本地库名（顶层 d1_databases）
 *   node scripts/db-name.mjs --env production      → env.production 的库名
 *
 * 回退顺序：wrangler.jsonc → package.json 的 `config.dbName` → `flarestarter-db`。
 * 找不到时静默回落，绝不抛错——`db:*` 脚本要能挂在尚未 `cp wrangler.example.jsonc
 * wrangler.jsonc` 的仓库上跑。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_DB_NAME = 'flarestarter-db'

/**
 * 去掉 JSONC 的注释：`//` 行注释与 `/* … *\/` 块注释，**字符串里的不算**。
 *
 * 为什么必须做：`wrangler.jsonc` 是给人读的，注释里完全可能写着
 * `// "database_name": "old-db"` 这种「以前叫什么」的说明。不剥注释，第一版
 * 正则就会把注释里的旧库名当成真配置，于是 `db:migrate` 跑去迁移一个不存在的库。
 *
 * 不用正则一把梭：`//` 会出现在 URL 里（`https://…`），只能逐字符扫。
 * 注释内容用空格替换（换行保留），这样报错行号仍然对得上原文件。
 */
export function stripJsonComments(text) {
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]

    if (inLine) {
      if (ch === '\n') {
        inLine = false
        out += ch
      } else {
        out += ' '
      }
      continue
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false
        out += '  '
        i++ // 跳过 '/'
      } else {
        out += ch === '\n' ? '\n' : ' '
      }
      continue
    }

    if (inString) {
      out += ch
      if (ch === '\\') {
        // 转义：把下一个字符原样吞进来，`\"` 不会结束字符串。
        out += next ?? ''
        i++
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      inLine = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlock = true
      i++
      continue
    }

    out += ch
  }

  return out
}

/**
 * 取出某个顶层键后面那个 `{ ... }` 块的文本（含嵌套）。
 *
 * 用一个花括号深度扫描，而不是正则：env 块里嵌着 d1_databases / r2_buckets 数组，
 * 正则匹配不到配对的右括号，早期版本因此把 `env` 里靠前的环境误读成了 production 的库名。
 */
function objectBlockAfter(text, startAt) {
  const open = text.indexOf('{', startAt)
  if (open === -1) return undefined
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(open, i + 1)
    }
  }
  return undefined
}

/** 该片段里 `database_name` 的值（一个 env 块内只有一个 DB binding，取第一个即可）。 */
function databaseNameIn(text) {
  return text.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1]
}

/**
 * 读出指定环境的 D1 库名。不传 `env` 时读顶层配置（本地开发用的那个库）。
 *
 * 不引入 JSON5 解析器：`wrangler.jsonc` 带注释和尾逗号，标准 `JSON.parse` 会拒；
 * 而 `wrangler` 自己的解析器要连带拉起整个 CLI。剥注释 + 花括号扫描已经足够精确。
 */
export function resolveDbName({
  env,
  wranglerPath = 'wrangler.jsonc',
  packagePath = 'package.json',
} = {}) {
  if (existsSync(wranglerPath)) {
    const raw = stripJsonComments(readFileSync(wranglerPath, 'utf8'))
    if (env) {
      // 定位 `env` 对象，再在它里面定位 `"<env>": {`
      const envRootAt = raw.search(/"env"\s*:\s*\{/)
      const envRoot = envRootAt === -1 ? undefined : objectBlockAfter(raw, envRootAt)
      if (envRoot) {
        const at = envRoot.search(new RegExp(`"${env}"\\s*:\\s*\\{`))
        const block = at === -1 ? undefined : objectBlockAfter(envRoot, at)
        const name = block && databaseNameIn(block)
        if (name) return name
      }
    } else {
      // 顶层：`"env": {` 之前的部分就是顶层配置
      const envRootAt = raw.search(/"env"\s*:\s*\{/)
      const topLevel = envRootAt === -1 ? raw : raw.slice(0, envRootAt)
      const name = databaseNameIn(topLevel)
      if (name) return name
    }
  }

  if (existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
      if (pkg?.config?.dbName) return pkg.config.dbName
    } catch {
      // package.json 读不动就继续回退，不该让 db:* 挂掉
    }
  }

  return DEFAULT_DB_NAME
}

/**
 * 这个模块是被 `node scripts/db-name.mjs` 直接跑，还是被测试 import？
 *
 * 不能写 `import.meta.url === \`file://${process.argv[1]}\``：那样在含空格、
 * 中文、Windows 盘符的路径上永远不相等（`file://` 只是 URL 编码之后长得像），
 * 而且 `process.argv[1]` 在 `node --test` / `vitest` 下指向别人的入口。
 * `pathToFileURL` 做的是规范要求的编码，比较的才是同一个东西。
 */
function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href
  } catch {
    // 拿不到合法的 argv[1]：当作被 import，别打印任何东西。
    return false
  }
}

if (isDirectRun()) {
  const envAt = process.argv.indexOf('--env')
  const env = envAt === -1 ? undefined : process.argv[envAt + 1]
  process.stdout.write(resolveDbName({ env }))
}

export { DEFAULT_DB_NAME }
