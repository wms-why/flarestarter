import { createRootRoute, HeadContent, Outlet, Scripts, useParams, useRouterState } from '@tanstack/react-router'
import { isLocale, localeFromPathname, interpolate } from '@/features/i18n/locale'
import { seoCopy } from '@/features/i18n/core/pages'
import type { CoreDict } from '@/features/i18n/slices'
import { getBootState } from '@/server/preferences'
import { resolveAdminFlags, resolvePublicFlags } from '@/lib/features'
import { logger } from '@/lib/logger'
import { Toaster } from '@/components/ui/sonner'
import { useResolvedTheme } from '@/features/theme/use-resolved-theme'
import { GoogleAnalytics } from '@/features/analytics/google-analytics'
import appCss from '@/styles/app.css?url'

export const Route = createRootRoute({
  head: ({ matches }) => {
    // 根 head 是**兜底**：页面自己的 head 会覆盖 title/description。core 由
    // locale 布局的 beforeLoad 放进 context，这里从匹配链里取（同步、无 IO）。
    // 匹配链里没有 core（例如 locale 布局之前就报错）时用一个最小的英文兜底，
    // 绝不为了兜底把两种语言的 core 静态编进 entry。
    const core = matches
      .map((m) => (m.context as { core?: CoreDict } | undefined)?.core)
      .find((v): v is CoreDict => !!v)
    const { title, description } = core
      ? seoCopy(core, 'site')
      : { title: interpolate('{app}'), description: interpolate('{app}') }
    return {
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title },
      { name: 'description', content: description },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { property: 'og:type', content: 'website' },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', href: '/favicon.ico', sizes: '48x48' },
      { rel: 'icon', type: 'image/png', href: '/logo192.png', sizes: '192x192' },
      { rel: 'apple-touch-icon', href: '/logo192.png' },
      // Served by a route (not `public/`) because the app name is a build-time
      // value that a static file cannot read.
      { rel: 'manifest', href: '/manifest.webmanifest' },
    ],
    }
  },
  loader: async () => {
    // Never throw here: if the root loader errors, the error page replaces
    // RootComponent — i.e. the <html>/<head> shell and stylesheet — and every
    // page on the site renders as an unstyled fragment. The payload is
    // cosmetic/optional (theme cookie, header user, flags), so a failure (e.g. a
    // D1 blip in the session read) degrades to defaults instead.
    //
    // One server fn, not a waterfall: `getBootState` returns the theme, the user
    // and both flag sets (public for everyone, admin-only only for a verified
    // admin), so the shell waits for a single hop.
    try {
      return await getBootState()
    } catch (error) {
      // `logger` (not `reportError`) because this module is bundled for the
      // browser: `src/server/error-reporting.ts` pulls in `@sentry/cloudflare`.
      logger.error('root boot state failed; rendering defaults', { error })
      return {
        theme: 'dark' as const,
        themeFromCookie: false,
        user: null,
        publicFlags: resolvePublicFlags({}),
        adminFlags: resolveAdminFlags({}),
      }
    }
  },
  component: RootComponent,
})

/* Pre-paint theme resolution for cookie-less visitors: SSR defaults to dark
 * (brand), this flips to light when the OS prefers it — before first paint, so
 * there is no flash. It deliberately does NOT write a cookie: visitors keep
 * following their system until they click the toggle (which does write one). */
const THEME_BOOT_SCRIPT = `(function(){try{if(!/(?:^|;\\s*)theme=/.test(document.cookie)&&matchMedia('(prefers-color-scheme: light)').matches){document.documentElement.classList.replace('dark','light')}}catch(e){}})()`

function RootComponent() {
  const { theme } = Route.useLoaderData()
  const params = useParams({ strict: false }) as { locale?: string }
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  // Validate before use: on 404s the optional {-$locale} param swallows the
  // first path segment, so `/no-such-page` would otherwise become lang="no-such-page".
  // /docs 在 locale 组外且内容目前只有中文——lang 跟内容走，别向搜索引擎/读屏标错语言
  // （docs 翻译成英文时同步改这里）。
  const lang = isLocale(params.locale) ? params.locale : pathname.startsWith('/docs') ? 'zh' : localeFromPathname(pathname)
  const resolvedTheme = useResolvedTheme(theme)
  return (
    <html lang={lang} className={theme} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
        <Toaster theme={resolvedTheme} />
        {/* Cloudflare Web Analytics needs no markup here: Cloudflare injects the
         * beacon script at the edge for proxied HTML responses. */}
        {/* Google Analytics 4 renders nothing and loads no script unless the
         * build was configured with GA_MEASUREMENT_ID (see lib/analytics.ts). */}
        <GoogleAnalytics />
      </body>
    </html>
  )
}
