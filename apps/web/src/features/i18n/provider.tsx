import * as React from 'react'
import { loadCore, type CopyId, type CoreDict } from './slices'
import { LOCALE_META, defaultLocale, interpolate, localeFromPathname, translate, type Locale } from './locale'
import type { Dict } from './dictionaries/en'
import type { TranslationArgs, TranslationKey } from './keys'

/** 泛型函数类型：key 决定尾参（无占位符就不接受参数，有就必须传全）。 */
export type TFn = <K extends TranslationKey>(key: K, ...args: TranslationArgs<K>) => string

/** 原生的复数类别（`one` / `other` / `few` …），由 `Intl.PluralRules` 按语言给出。 */
export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }

/**
 * 按语言规则选一条文案并插值。零第三方依赖——`Intl.PluralRules` 是平台内建的。
 * 缺对应类别时回退 `other`（英语/中文只有 one/other，其它语言可能多几档）。
 */
export function pluralize(
  forms: PluralForms,
  count: number,
  locale: Locale,
  params?: Record<string, string | number | undefined>,
): string {
  const rule = new Intl.PluralRules(LOCALE_META[locale].bcp47).select(count)
  return translateTemplate(forms[rule] ?? forms.other, { count, ...params })
}

function translateTemplate(value: string, params?: Record<string, string | number | undefined>): string {
  return interpolate(value, params)
}

/**
 * 富文本标签 → React 元素的默认映射。
 *
 * 文案里写 `<hl>…</hl>`，`tRich` 把它换成可样式化的节点。只有白名单里的标签会被
 * 识别，其余 `<…>` 原样保留（和未知占位符同样的原则：宁可露出，也不要静默吞掉）。
 */
const RICH_TAGS: Record<string, (children: React.ReactNode) => React.ReactNode> = {
  hl: (children) => <span className="text-primary">{children}</span>,
  strong: (children) => <strong>{children}</strong>,
  em: (children) => <em>{children}</em>,
  code: (children) => <code className="rounded bg-bg-alt px-1 py-0.5 font-mono text-[0.9em]">{children}</code>,
}

const RICH_RE = /<(hl|strong|em|code)>([\s\S]*?)<\/\1>/g

/** 把带白名单标签的文案解析成 ReactNode 数组（未匹配的标签原样留在文本里）。 */
export function renderRich(value: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let cursor = 0
  for (const match of value.matchAll(RICH_RE)) {
    const index = match.index ?? 0
    if (index > cursor) out.push(value.slice(cursor, index))
    const tag = match[1]
    out.push(<React.Fragment key={`${tag}-${index}`}>{RICH_TAGS[tag](match[2])}</React.Fragment>)
    cursor = index + match[0].length
  }
  if (cursor < value.length) out.push(value.slice(cursor))
  return out
}

export type TPluralFn = (
  forms: PluralForms,
  count: number,
  params?: Record<string, string | number | undefined>,
) => string

export type TRichFn = <K extends TranslationKey>(key: K, ...args: TranslationArgs<K>) => React.ReactNode

interface I18nValue {
  locale: Locale
  /** 当前页可用文案（core + 本页切片）。数组类文案只能经这里读。 */
  dict: Dict
  t: TFn
  tPlural: TPluralFn
  tRich: TRichFn
}

const I18nContext = React.createContext<I18nValue | null>(null)

/**
 * `core` 与 `copy` 都来自 locale 布局的 `beforeLoad`（按路加载、带缓存）。
 * 首帧渲染时字典已经在 context 里——不存在「先渲染 key、再等字典」的闪烁。
 */
export function I18nProvider({
  locale,
  core,
  copy,
  children,
}: {
  locale: Locale
  core: CoreDict
  copy?: Partial<Dict>
  children: React.ReactNode
}) {
  const value = React.useMemo<I18nValue>(() => {
    // 浅合并即可：切片的 namespace 互不重叠（由测试保证）。
    const dict = { ...core, ...copy } as Dict
    const t: TFn = (key, ...args) => translate(dict, key, ...args)
    const tRich: TRichFn = (key, ...args) => renderRich(translate(dict, key, ...args))
    const tPlural: TPluralFn = (forms, count, params) => pluralize(forms, count, locale, params)
    return { locale, dict, t, tPlural, tRich }
  }, [locale, core, copy])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useTranslation() {
  const ctx = React.useContext(I18nContext)
  if (!ctx) throw new Error('useTranslation 必须在 I18nProvider 内使用')
  return ctx
}

/** 读字典本身（`string[]` 这类非字符串叶子只能这样拿）。 */
export function useDict(): Dict {
  return useTranslation().dict
}

/**
 * 在 Provider 之外（404 / 错误页，或任意客户端模块）按路径猜语言并懒加载 core。
 *
 * 首帧一律用 `defaultLocale`：SSR 没有 `window`，而客户端首帧必须和 SSR 输出逐字
 * 一致，否则 `localizePath(locale, '/')` 会一边 `/`、一边 `/zh`，触发 hydration
 * mismatch。真实语言只在 `useEffect` 里探测，探测到再换 core（挂载后的更新是安全的）。
 */
export function useLazyCore(): { locale: Locale; core: CoreDict | null } {
  const [locale, setLocale] = React.useState<Locale>(defaultLocale)
  const [core, setCore] = React.useState<CoreDict | null>(null)
  React.useEffect(() => {
    const detected = localeFromPathname(window.location.pathname)
    let alive = true
    setLocale(detected)
    void loadCore(detected).then((loaded) => {
      if (alive) setCore(loaded)
    })
    return () => {
      alive = false
    }
  }, [])
  return { locale, core }
}

export type { CopyId }
