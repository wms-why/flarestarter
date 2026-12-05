import { createFileRoute, Outlet, redirect, notFound } from '@tanstack/react-router'
import { I18nProvider } from '@/features/i18n/provider'
import { isLocale, defaultLocale, stripDefaultLocalePrefix, type Locale } from '@/features/i18n/locale'
import { loadCopy } from '@/features/i18n/slices'
import { ImpersonationBanner } from '@/features/admin/components/impersonation-banner'

export const Route = createFileRoute('/{-$locale}')({
  beforeLoad: async ({ params, location, matches }) => {
    const loc = (params as { locale?: string }).locale
    if (loc === defaultLocale) {                    // '/en/...' → strip to canonical no-prefix
      // href (not pathname) so query/hash survive — /en/sponsor?status=success 带参回跳
      throw redirect({ href: stripDefaultLocalePrefix(location.href) })
    }
    if (loc !== undefined && !isLocale(loc)) throw notFound() // unknown segment

    const locale: Locale = isLocale(loc) ? loc : defaultLocale
    // 目标路由声明了哪些切片就加载哪些；父路由声明会被子路由继承，所以这里
    // 直接扫整条 match 链，不需要关心是谁声明的。
    const copy = await loadCopy(
      locale,
      matches.flatMap((m) => m.staticData?.copy ?? []),
    )
    return { locale, copy }
  },
  component: LocaleLayout,
})

function LocaleLayout() {
  const { locale, copy } = Route.useRouteContext()
  return (
    <I18nProvider locale={locale} copy={copy}>
      <ImpersonationBanner />
      <Outlet />
    </I18nProvider>
  )
}
