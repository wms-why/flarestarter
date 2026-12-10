/**
 * One login redirect, so no page drops the locale.
 *
 * `redirect({ to: '/{-$locale}/login' })` without params lands on the English
 * login page: `{-$locale}` is an *optional* path segment, so omitting it is
 * legal and silently resolves to the default locale. A Chinese visitor who hits
 * an expired session on `/zh/app` would come back to an English form — visible,
 * and easy to reintroduce in every handler that redirects on its own.
 *
 * `localeRouteParams()` is the single authority on "default locale has no
 * prefix", so the canonical `/login` (en) and `/zh/login` both come out right.
 *
 * Pure: no `@/lib/env`, no DB. Server fns, route loaders and middlewares all
 * import this module directly.
 */
import { redirect } from '@tanstack/react-router'
import { localeRouteParams, normalizeLocale } from '@/features/i18n/locale'

export function loginRedirect(locale?: unknown) {
  return redirect({
    to: '/{-$locale}/login',
    params: localeRouteParams(normalizeLocale(locale)),
  })
}
