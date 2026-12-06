import { defaultLocale, interpolate, isLocale, type Locale } from '../locale'
import type { en } from './en'

/**
 * `head()` 专用：SEO 文案只读 core，页面正文才走切片。
 *
 * `head()` 不是 React，读不到 Provider，也不参与 `staticData.copy` 的加载。core 由
 * locale 布局的 `beforeLoad` 按语言加载并放进 route context，`head({ match })` 从
 * `match.context.core` 同步取——所以任何路由（包括 404 兜底、错误边界）都能拿到，
 * 不需要 JSON island，也不需要模块级可变字典。
 *
 * 这里只 `import type`：core 的两种语言是动态加载的，pages.ts 本身不进任何 bundle。
 */
type CoreDict = typeof en

/** `seo` 下除 `auth` 外的页面（home/pricing/…）。 */
export type SeoPage = Exclude<keyof CoreDict['seo'], 'auth'>

/** `seo.auth` 下的工具页。 */
export type AuthPage = keyof CoreDict['seo']['auth']

/** 从 `head({ match })` 的 route match 里同步取 locale + core（无 IO、无 Provider）。 */
export function routeLocaleContext(match: { context: unknown }): {
  locale: Locale
  core: CoreDict | undefined
} {
  const ctx = match.context as { locale?: unknown; core?: CoreDict } | undefined
  return {
    locale: isLocale(ctx?.locale) ? ctx.locale : defaultLocale,
    core: ctx?.core,
  }
}

export function seoCopy(
  core: CoreDict | undefined,
  page: SeoPage,
): { title: string; description: string } {
  const seo = core?.seo[page]
  return {
    title: interpolate(seo?.title ?? ''),
    description: interpolate(seo?.description ?? ''),
  }
}

export function seoAuthTitle(core: CoreDict | undefined, page: AuthPage): string {
  return interpolate(core?.seo.auth[page] ?? '')
}
