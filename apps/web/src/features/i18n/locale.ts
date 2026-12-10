import type { Dict } from './dictionaries/en'
import type { TranslationArgs, TranslationKey } from './keys'
import { APP_NAME } from '@/lib/brand'
import { createLogger } from '@/lib/logger'

const missingKeyLog = createLogger('i18n')

export const locales = ['en', 'zh'] as const
export type Locale = (typeof locales)[number]
export const defaultLocale: Locale = 'en'

/**
 * 每个语言的展示与格式化元数据。
 *
 * `bcp47` 是显式给 `Intl` 用的——不要靠运行环境推断，浏览器/Worker 的默认
 * 语言可能和页面语言不一致（那正是 SSR 与客户端渲染结果不同的老坑）。
 * `ogLocale` 是 Open Graph 要的 `language_TERRITORY` 形态。
 */
export const LOCALE_META: Record<Locale, { label: string; bcp47: string; ogLocale: string }> = {
  en: { label: 'English', bcp47: 'en-US', ogLocale: 'en_US' },
  zh: { label: '中文', bcp47: 'zh-CN', ogLocale: 'zh_CN' },
}

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (locales as readonly string[]).includes(value)
}

/** 把任意输入（路由参数、cookie、strings）归一成合法 Locale；不认识的回退默认。 */
export function normalizeLocale(value: unknown): Locale {
  if (isLocale(value)) return value
  if (typeof value === 'string') {
    const base = value.toLowerCase().split('-')[0]
    if (isLocale(base)) return base
  }
  return defaultLocale
}

/** 从 URL pathname 猜当前语言（`/zh/...` → `zh`，其余 → 默认语言）。 */
export function localeFromPathname(pathname: string): Locale {
  const first = pathname.split('/')[1]
  return isLocale(first) ? first : defaultLocale
}

/** 默认语言不带路径前缀；其余语言带 `/{locale}`。 */
export function localeRouteParams(locale: Locale): { locale: Locale } | Record<string, never> {
  return locale === defaultLocale ? {} : { locale }
}

/** 插值参数表。值允许显式 `undefined`——语义是「没传」，见 `interpolate()` 的注释。 */
type Params = Record<string, string | number | undefined>

/**
 * 全局插值参数：`{app}` 在**所有**文案里解析成当前构建的品牌名。
 *
 * 为什么放在 translate() 而不是每个调用点：品牌名出现在几十条文案里，
 * 每条都记得传 `{ app: APP_NAME }` 是不可维护的，漏一条就渲染出字面的
 * `{app}`。放在这里，下游改 `.env.dev` / `.env.prod` 一处，全站生效。
 */
const GLOBAL_PARAMS: Params = { app: APP_NAME }

/**
 * 把一个文案模板里的 `{var}` 替换成参数值。
 *
 * 独立成函数（而不是只存在于 `translate()` 里）是因为还有一类文案不走 i18n 字典
 * 却同样要嵌品牌名——例如套餐的 `LocalizedText`（`features/billing/plans.config.ts`）。
 * 让它们调用 `translate()` 是不行的（那个函数的入参是完整的 `Dict`），而各自再实现
 * 一遍替换则会让 `{app}` 的语义分叉。
 *
 * `{app}` 来自全局参数，调用点显式传的同名参数可以覆盖它。
 * 未知占位符**原样保留**（`{unknown}`）——宁可露出占位符，也不要静默吞掉排查线索。
 *
 * 显式传 `{ app: undefined }` 视为**没传**：`{...params}` 会把全局值覆盖成 `undefined`，
 * 而 `name in merged` 仍然为真，于是整条文案里的品牌名会变成字面的 `"undefined"`。调用点的
 * `app` 常常来自「可能为空」的配置，所以按值判断（而不是 `in`）才守得住这条不变量。
 */
export function interpolate(value: string, params?: Params): string {
  const merged: Params = { ...GLOBAL_PARAMS, ...params }
  return value.replace(/\{(\w+)\}/g, (_, name: string) => {
    const resolved = merged[name] ?? GLOBAL_PARAMS[name]
    return resolved === undefined ? `{${name}}` : String(resolved)
  })
}

/**
 * 按点路径取文案，**不做**缺失处理——给测试/工具检查「这个 key 到底存在吗」。
 * 运行时请用 `translate()`。
 */
export function lookup(dict: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in acc) return (acc as Record<string, unknown>)[part]
    return undefined
  }, dict)
  return typeof value === 'string' ? value : undefined
}

/** 缺 key 时：生产只上报（页面回退成 key 本身，便于线上定位），开发直接抛错。
 *  静默回退是历史上最贵的坑——文案 key 拼错后只有肉眼能发现。 */
function reportMissingKey(key: string): void {
  // JSON line, not prose: a missing key is a data problem that shows up as a
  // count in Workers Logs, and the field name makes it filterable.
  missingKeyLog.error('missing translation key', { key })
  if (import.meta.env.DEV) {
    throw new Error(
      `[i18n] missing translation key: ${key} — 修字典或去掉这个调用（DEV 下缺 key 直接抛错）`,
    )
  }
}

/** 按点路径取文案；缺失上报（DEV 抛错）；支持 {var} 插值（`{app}` 缺省可用）。 */
export function translate<K extends TranslationKey>(
  dict: Partial<Dict>,
  key: K,
  ...args: TranslationArgs<K>
): string {
  const params = args[0] as Params | undefined
  const value = lookup(dict, key)
  if (value === undefined) {
    reportMissingKey(key)
    return key
  }
  // 注意这里**不能**提前 `if (!params) return value` 返回：`common.appName` 这类不传参的
  // 调用同样要拿到 `{app}` 的替换结果，否则整站会渲染出字面的 `{app}`。
  return interpolate(value, params)
}

/**
 * 剥掉**已注册** locale 的路径前缀，且只剥真实的语言段。
 *
 * 不能用 `/^\/[a-z]{2}/`：`/ai`、`/go`、`/ui` 这类两字母路由会被误伤。
 * query/hash 不在这里处理（入参是 pathname）。
 */
export function stripLocalePrefix(pathname: string): string {
  for (const locale of locales) {
    const prefix = `/${locale}`
    if (pathname === prefix || pathname === `${prefix}/`) return '/'
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length) || '/'
  }
  return pathname
}

/** 从完整 href 上剥掉冗余的默认语言前缀，保留 query 和 hash——
 *  规范化重定向用（`/en/pricing?ref=x` → `/pricing?ref=x`）。 */
export function stripDefaultLocalePrefix(href: string): string {
  const prefix = `/${defaultLocale}`
  if (href !== prefix && !href.startsWith(`${prefix}/`) && !href.startsWith(`${prefix}?`) && !href.startsWith(`${prefix}#`)) {
    return href
  }
  const rest = href.slice(prefix.length)
  if (rest === '') return '/'
  if (rest.startsWith('?') || rest.startsWith('#')) return `/${rest}`
  return rest
}

/** en 无前缀；其余 locale 加 /{locale} 前缀。 */
export function localizePath(locale: Locale, path: string): string {
  const clean = path === '/' ? '' : path
  if (locale === defaultLocale) return clean || '/'
  return `/${locale}${clean}` || `/${locale}`
}

/** SSR 语言协商：cookie 优先，其次 Accept-Language，最后默认。 */
export function negotiateLocale(
  cookieLocale: string | undefined,
  acceptLanguage: string | null,
): Locale {
  if (isLocale(cookieLocale)) return cookieLocale
  if (acceptLanguage) {
    // 先按 `;q=` 权重解析，再稳定排序（同权重保持请求顺序）。`q` 缺省为 1，
    // 非法值或 `q <= 0` 的条目直接丢弃——它们表示「不要这个语言」。
    const candidates = acceptLanguage.split(',').map((part, index) => {
      const [rawTag, ...params] = part.split(';')
      let q = 1
      for (const param of params) {
        const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param)
        if (match) {
          const parsed = Number(match[1])
          q = Number.isFinite(parsed) ? parsed : Number.NaN
        }
      }
      const tag = rawTag.trim().toLowerCase()
      return { base: tag.split('-')[0], q, index }
    })
    candidates.sort((a, b) => b.q - a.q || a.index - b.index)
    for (const { base, q } of candidates) {
      if (!Number.isFinite(q) || q <= 0) continue
      if (isLocale(base)) return base
    }
  }
  return defaultLocale
}
