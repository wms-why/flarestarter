import { interpolate, lookup } from '../locale'
import { en } from './en'
import { zh } from './zh'

/**
 * `head()` 专用：SEO 文案只读 core，页面正文才走切片。
 *
 * `head()` 不是 React，读不到 Provider，也不参与 `staticData.copy` 的加载；把
 * title/description 放在 core 里，任何路由（包括 404 兜底、错误边界）都能同步拿到，
 * 不需要 JSON island，也不需要模块级可变字典。
 */
type SeoPage = 'site' | 'home' | 'pricing' | 'waitlist' | 'sponsor' | 'changelog' | 'terms' | 'privacy'
type AuthPage = 'login' | 'register' | 'forgot' | 'reset' | 'verify'

const dicts = { en, zh }

function coreDict(locale: string | undefined) {
  return locale === 'zh' ? dicts.zh : dicts.en
}

export function seoCopy(
  locale: string | undefined,
  page: SeoPage,
): { title: string; description: string } {
  const dict = coreDict(locale)
  return {
    title: interpolate(lookup(dict, `seo.${page}.title`) ?? ''),
    description: interpolate(lookup(dict, `seo.${page}.description`) ?? ''),
  }
}

export function seoAuthTitle(locale: string | undefined, page: AuthPage): string {
  return interpolate(lookup(coreDict(locale), `seo.auth.${page}`) ?? '')
}
