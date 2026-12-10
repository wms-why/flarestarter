import type { NoParamKey } from '@/features/i18n/keys'

/** Better-Auth 错误对象 → auth.errors.* i18n key。 */
/**
 * 登录/注册/改密失败时可能显示的 key。
 *
 * 收窄成这 8 条（而不是整个 `TranslationKey`）是**占位符参数类型化**的要求：调用点
 * `t(mapAuthError(err))` 没法给一个「可能是任意 key」的值补参数，所以错误映射必须
 * 声明自己只会返回无占位符的 key。`satisfies readonly NoParamKey[]` 让这条约束由编译器
 * 守着：往表里加一条带 `{name}` 的 key 会在这里就编译失败，而不是渲染出占位符。
 */
export const AUTH_ERROR_KEYS = [
  'auth.errors.rateLimited',
  'auth.errors.invalidCredentials',
  'auth.errors.emailExists',
  'auth.errors.emailNotVerified',
  'auth.errors.invalidToken',
  'auth.errors.weakPassword',
  'auth.errors.captchaFailed',
  'auth.errors.unknown',
] as const satisfies readonly NoParamKey[]

export type AuthErrorKey = (typeof AUTH_ERROR_KEYS)[number]

export function mapAuthError(
  error: { code?: string; message?: string; status?: number } | undefined | null,
): AuthErrorKey {
  if (error?.status === 429) return 'auth.errors.rateLimited'
  const map: Record<string, AuthErrorKey> = {
    INVALID_EMAIL_OR_PASSWORD: 'auth.errors.invalidCredentials',
    USER_ALREADY_EXISTS: 'auth.errors.emailExists',
    // better-auth answers a duplicate signup with the generic success response
    // only while verification is enforced. With AUTH_EMAIL_VERIFY=false it fails
    // outright under this longer code, which would otherwise show as "unknown".
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'auth.errors.emailExists',
    EMAIL_NOT_VERIFIED: 'auth.errors.emailNotVerified',
    INVALID_TOKEN: 'auth.errors.invalidToken',
    PASSWORD_TOO_SHORT: 'auth.errors.weakPassword',
    PASSWORD_TOO_LONG: 'auth.errors.weakPassword',
  }
  const code = error?.code
  if (code && map[code]) return map[code]
  // Turnstile/captcha plugin failures surface as a message, not a mapped code.
  if (/captcha/i.test(error?.message ?? '')) return 'auth.errors.captchaFailed'
  return 'auth.errors.unknown'
}
