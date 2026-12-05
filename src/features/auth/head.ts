import { seoAuthTitle } from '@/features/i18n/core/pages'

/** auth 工具页共用 head：per-page title（不再回落全站默认标题）+ noindex
 *  （/login 与 /zh/login 互为无标注的重复内容，工具页无搜索价值，直接不进索引）。
 *  文案来自 core 的 `seo.auth.*`——`head()` 不参与切片加载，只能读 core。 */
export function authPageHead(
  params: unknown,
  key: 'login' | 'register' | 'forgot' | 'reset' | 'verify',
) {
  const locale = (params as { locale?: string })?.locale
  return {
    meta: [{ title: seoAuthTitle(locale, key) }, { name: 'robots', content: 'noindex' }],
  }
}
