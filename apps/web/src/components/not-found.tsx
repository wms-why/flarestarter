/**
 * 默认 404 页（router 的 defaultNotFoundComponent）。
 *
 * 可能渲染在 I18nProvider / locale 布局之外，所以不能 `useTranslation()`：
 * 从 pathname 猜语言，再懒加载对应语言的 core（不会把两种语言静态编进 entry）。
 * SSR 时没有 window，先用默认语言，客户端挂载后切到真实语言。
 */
import { useEffect } from 'react'
import { useLazyCore } from '@/features/i18n/provider'
import { interpolate, localizePath } from '@/features/i18n/locale'

export function NotFound() {
  const { locale, core } = useLazyCore()
  const copy = core?.errors
  const title = copy?.notFoundTitle ?? 'Page not found'

  // document.title, not a rendered <title>: the root head() already emits one,
  // and React 19 hoisting would append a second (invalid, and browsers keep the first).
  useEffect(() => {
    document.title = interpolate(copy?.pageNotFoundTitle ?? 'Page not found — {app}')
  }, [copy])

  return (
    <main className="grid-bg flex min-h-screen flex-col items-center justify-center gap-[18px] p-8 text-center">
      <span className="kicker">{copy?.notFoundKicker ?? '// route not found'}</span>
      <div className="font-display text-[120px] font-bold leading-none tracking-[-4px] text-primary">404</div>
      <h1 className="font-display text-[28px] font-semibold tracking-[-0.6px]">{title}</h1>
      <p className="m-0 max-w-[30em] text-base leading-relaxed text-fg-2">
        {copy?.notFoundBody ?? 'This route never shipped. Check the URL or head back to safe harbor.'}
      </p>
      <a
        href={localizePath(locale, '/')}
        className="inline-flex h-13 items-center gap-2 rounded-[6px] bg-primary px-6 text-base font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
      >
        {copy?.backHome ?? 'Back to home'}
      </a>
    </main>
  )
}
