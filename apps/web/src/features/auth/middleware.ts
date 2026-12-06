/**
 * Server-side auth utilities for route loaders and server functions.
 *
 * `requireUser()` returns `{ id, email }` where `id` is the user_id.
 * Business code should pass `id` to `scopeFromUser(id)` from `@/db/scope`
 * and use `ownedBy` / `withOwner` — never hand-write user filters.
 */
import { createServerFn } from '@tanstack/react-start'
import { redirect } from '@tanstack/react-router'
import { env } from '@/lib/env'
import { readUser } from './readUser.server'
import { isEmailVerificationEnabled } from './email-verification'
import { localeRouteParams, normalizeLocale } from '@/features/i18n/locale'

export const getOptionalUser = createServerFn({ method: 'GET' }).handler(
  async (): Promise<{ id: string; email: string } | null> => readUser(),
)

export const requireUser = createServerFn({ method: 'GET' })
  // locale 由调用方（路由 loader 的 params）传入：server fn 在客户端导航时经 RPC 调用，
  // 无法从请求 URL 推断页面语言；不带 params 的 '/{-$locale}/login' 会恒定跳到英文登录页。
  .validator((d?: { locale?: string }) => ({ locale: localeRouteParams(normalizeLocale(d?.locale)).locale }))
  .handler(async ({ data }) => {
    const user = await readUser()
    if (!user) throw redirect({ to: '/{-$locale}/login', params: { locale: data?.locale } })
    return user
  })

export const getEnabledSocialProviders = createServerFn({ method: 'GET' }).handler(async () => {
  const out: Array<'google' | 'github'> = []
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) out.push('google')
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) out.push('github')
  return out
})

/** Public Turnstile site key for the auth forms, or null when bot protection is off. */
export const getTurnstileSiteKey = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string | null> => env.TURNSTILE_SITE_KEY || null,
)

/**
 * Whether sign-up demands a verified email. The register form needs it to know
 * where to send a fresh user: verification on → "check your inbox", off →
 * straight into the dashboard (better-auth already returned a session).
 */
export const getEmailVerificationRequired = createServerFn({ method: 'GET' }).handler(
  async (): Promise<boolean> => isEmailVerificationEnabled(env),
)
