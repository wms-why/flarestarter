import { LOCALE_META, type Locale } from './locale'

/**
 * 语言感知但**确定性**的数字/日期格式化。
 *
 * 为什么不用裸 `toLocaleString()`：它读运行环境的默认语言与时区——Worker（UTC、
 * 默认 en-US）和浏览器（用户本地时区）结果不同，SSR 输出的 HTML 与客户端首帧不一致，
 * React 会报 hydration mismatch。这里显式给 `Intl` 传 BCP-47 和 `timeZone: 'UTC'`，
 * 两边算出的字符串一定相同。
 */

/** 数字：`1234567` → `1,234,567`（按 locale 的分组/小数点）。 */
export function formatNumber(value: number, locale: Locale): string {
  return new Intl.NumberFormat(LOCALE_META[locale].bcp47).format(value)
}

/** 日期：默认 UTC、日期部分；显式给 `options` 时以它为准（仍默认 UTC）。 */
export function formatDate(
  value: Date | string | number,
  locale: Locale,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' },
): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(LOCALE_META[locale].bcp47, {
    timeZone: 'UTC',
    ...options,
  }).format(date)
}
