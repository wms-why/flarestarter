/**
 * 字典的静态检查原语（纯函数，无 vitest 依赖）。
 *
 * 这些检查只回答「字典本身是否自洽」：两种语言的 key 是否一一对应、占位符是否
 * 一致、有没有把 key 当文案、有没有整句没翻译、有没有把品牌名写成字面量。
 * 「代码里用的 key 是否存在」由 `i18n.usage.node.test.ts` 走 TypeScript AST 检查。
 */

export interface Entry {
  key: string
  value: string
}

/**
 * 把字典拍平成 `key → value`。
 *
 * 数组也展开（`sponsor.tiers.backer.perks[0]`），因为数组内容同样是文案，两种语言
 * 的条目数必须一致。之所以用 `[i]` 而不是 `.i`，是为了让它在报错信息里一眼看出
 * 这是数组下标、不是可用的 `t()` key。
 */
export function flatten(node: unknown, prefix = ''): Entry[] {
  const out: Entry[] = []
  const walk = (n: unknown, path: string) => {
    if (typeof n === 'string') {
      out.push({ key: path, value: n })
      return
    }
    if (Array.isArray(n)) {
      n.forEach((v, i) => walk(v, `${path}[${i}]`))
      return
    }
    if (n && typeof n === 'object') {
      for (const [k, v] of Object.entries(n)) walk(v, path ? `${path}.${k}` : k)
    }
  }
  walk(node, prefix)
  return out
}

/** 两种语言的 key 集合差异。返回人可读的缺失/多余条目。 */
export function diffKeys(base: Entry[], other: Entry[]): string[] {
  const baseKeys = new Set(base.map((e) => e.key))
  const otherKeys = new Set(other.map((e) => e.key))
  const missing = [...baseKeys].filter((k) => !otherKeys.has(k))
  const extra = [...otherKeys].filter((k) => !baseKeys.has(k))
  return [
    ...missing.map((k) => `missing: ${k}`),
    ...extra.map((k) => `extra: ${k}`),
  ]
}

/** 模板里的占位符名（`{name}` → `name`），去重排序。 */
export function placeholders(value: string): string[] {
  return [...new Set([...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort()
}

/**
 * 值里**形状不对**的占位符（`{ name }`、`{a-b}`、`{}`、落单的 `{` / `}`）。
 *
 * 运行时只认 `/\{(\w+)\}/`，而类型层的 `Placeholders<S>` 认的是 `{…}` 里的任意内容。两者
 * 不一致时，调用点会「编译通过、界面上留着 `{ name }`」——所以在数据侧把形状钉死：字典里
 * 只允许 `{word}`。
 */
export function malformedPlaceholders(value: string): string[] {
  const groups = [...value.matchAll(/\{[^{}]*\}/g)].map((m) => m[0])
  const stray = value.replace(/\{[^{}]*\}/g, '').match(/[{}]/g) ?? []
  return [...groups.filter((g) => !/^\{\w+\}$/.test(g)), ...stray.map((s) => `stray ${s}`)]
}

/** 同 key 的两个语言值占位符不一致的条目。 */
export function diffPlaceholders(base: Entry[], other: Entry[]): string[] {
  const otherMap = new Map(other.map((e) => [e.key, e.value]))
  const out: string[] = []
  for (const { key, value } of base) {
    const peer = otherMap.get(key)
    if (peer === undefined) continue
    const a = placeholders(value).join(',')
    const b = placeholders(peer).join(',')
    if (a !== b) out.push(`${key}: {${a}} vs {${b}}`)
  }
  return out
}

/** key 形文本（`ns.key`）——这类值上屏就是事故（缺 key 的典型症状）。 */
export function keyShapedValues(entries: Entry[]): string[] {
  const keyish = /^[a-z][\w-]*(\.[\w-]+)+$/
  return entries
    .filter((e) => keyish.test(e.value))
    .map((e) => `${e.key} = ${JSON.stringify(e.value)}`)
}

/** 空值。少数条目**故意**为空（中文句子尾部不需要句号），按 key 白名单放行。 */
export function emptyValues(entries: Entry[], allow: readonly string[] = []): string[] {
  const allowed = new Set(allow)
  return entries
    .filter((e) => !allowed.has(e.key) && e.value.trim() === '')
    .map((e) => e.key)
}

/**
 * 富文本标签的开关序列（`<hl>a</hl>` → `['hl', '/hl']`）。
 *
 * 标签不是占位符，`placeholders()` 看不见它们；但标签写歪（少闭合、拼错名字）同样
 * 会让界面露出字面标签文本，所以在数据侧单独校验。
 */
export function richTags(value: string): string[] {
  return [...value.matchAll(/<\/?([a-z][\w-]*)\s*>/g)].map((m) => {
    const open = m[0].startsWith('</') ? '/' : ''
    return `${open}${m[1]}`
  })
}

/** 未成对闭合的富文本标签（按出现顺序做栈匹配）。 */
export function unbalancedRichTags(value: string): string[] {
  const stack: string[] = []
  const bad: string[] = []
  for (const token of richTags(value)) {
    if (!token.startsWith('/')) {
      stack.push(token)
      continue
    }
    const open = token.slice(1)
    if (stack.pop() !== open) bad.push(token)
  }
  return [...bad, ...stack.map((t) => `unclosed ${t}`)]
}

/** 与基准语言逐字相同的条目（整句没翻译的典型信号）。 */
export function sameAsBase(base: Entry[], other: Entry[], allow: readonly string[] = []): string[] {
  const allowed = new Set(allow)
  const baseMap = new Map(base.map((e) => [e.key, e.value]))
  return other
    .filter((e) => !allowed.has(e.key) && baseMap.get(e.key) === e.value)
    .map((e) => `${e.key} = ${JSON.stringify(e.value)}`)
}

/** 把品牌名写成字面量的条目（约定是用 `{app}`，改名时只动 `.env.dev` / `.env.prod`）。 */
export function literalBrand(entries: Entry[], brand: string): string[] {
  if (!brand) return []
  return entries
    .filter((e) => e.value.includes(brand))
    .map((e) => `${e.key} = ${JSON.stringify(e.value)}`)
}

/** 顶层 namespace 列表（用于断言切片归属没有漂移）。 */
export function namespaces(node: unknown): string[] {
  if (!node || typeof node !== 'object') return []
  return Object.keys(node as Record<string, unknown>).sort()
}
