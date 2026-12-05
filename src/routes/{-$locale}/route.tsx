import { createFileRoute, Outlet, redirect, notFound } from '@tanstack/react-router'
import { useEffect } from 'react'
import { I18nProvider } from '@/features/i18n/provider'
import { isLocale, defaultLocale, stripDefaultLocalePrefix, type Locale } from '@/features/i18n/locale'
import { loadCopy, loadCore, type CoreDict } from '@/features/i18n/slices'
import { ImpersonationBanner } from '@/features/admin/components/impersonation-banner'

export const Route = createFileRoute('/{-$locale}')({
  beforeLoad: async ({ params, location, matches }): Promise<{
    locale: Locale
    core: CoreDict
    copy: Awaited<ReturnType<typeof loadCopy>>
  }> => {
    const loc = (params as { locale?: string }).locale
    if (loc === defaultLocale) {                    // '/en/...' → strip to canonical no-prefix
      // href (not pathname) so query/hash survive — /en/sponsor?status=success 带参回跳
      throw redirect({ href: stripDefaultLocalePrefix(location.href) })
    }
    if (loc !== undefined && !isLocale(loc)) throw notFound() // unknown segment

    const locale: Locale = isLocale(loc) ? loc : defaultLocale
    // core 与页面切片同时按语言加载：core 只进当前语言的 chunk，英文读者不会
    // 下载中文的 chrome/SEO 文案。
    const [core, copy] = await Promise.all([
      loadCore(locale),
      loadCopy(
        locale,
        matches.flatMap((m) => m.staticData?.copy ?? []),
      ),
    ])
    return { locale, core, copy }
  },
  component: LocaleLayout,
})

function LocaleLayout() {
  const { locale, core, copy } = Route.useRouteContext()
  // 直接访问 /zh/register、/zh/forgot-password 而没有点过 LangSwitch 的访客，
  // 也要拿到中文的验证/重置邮件：把当前路由语言同步进 cookie（auth 邮件按它选语言）。
  useEffect(() => {
    const match = /(?:^|;\s*)locale=([^;]*)/.exec(document.cookie)
    if (match?.[1] !== locale) {
      document.cookie = `locale=${locale}; path=/; max-age=31536000; samesite=lax`
    }
  }, [locale])
  return (
    <I18nProvider locale={locale} core={core} copy={copy}>
      <ImpersonationBanner />
      <Outlet />
    </I18nProvider>
  )
}
