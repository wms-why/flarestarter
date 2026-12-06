import { routeLocaleContext, seoAuthTitle, type AuthPage } from '@/features/i18n/core/pages'

/** auth 工具页共用 head：per-page title（不再回落全站默认标题）+ noindex
 *  （/login 与 /zh/login 互为无标注的重复内容，工具页无搜索价值，直接不进索引）。
 *  文案来自 locale 布局 beforeLoad 放进 context 的 core 的 `seo.auth.*`。 */
export function authPageHead(match: { context: unknown }, key: AuthPage) {
  const { core } = routeLocaleContext(match)
  return {
    meta: [{ title: seoAuthTitle(core, key) }, { name: 'robots', content: 'noindex' }],
  }
}
