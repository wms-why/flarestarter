/**
 * 邮件服务商：仅支持 Flowmails。
 *
 * 单一通道，没有服务商开关：配了 `EMAIL_FLOWMAILS_APIKEY` 就真发，没配就降级到
 * console transport（见 `email.server.ts`）。这条「缺 key → 功能关闭」的规则与
 * 其它可选集成一致，见 AGENTS.md。
 *
 * 纯函数、无 `cloudflare:workers` 依赖，所以 `email-verification.ts` 与
 * `env-validate.ts` 都能直接复用同一套判定，不会各自再实现一遍。
 */

/** Flowmails API key 的环境变量名。 */
export const EMAIL_API_KEY_VAR = 'EMAIL_FLOWMAILS_APIKEY'

export interface EmailEnv {
  EMAIL_FLOWMAILS_APIKEY?: string
  EMAIL_FROM?: string
}

/** 发件人：地址 + 可选显示名。Flowmails 要求 `from` 是纯地址，显示名走 `fromName`。 */
export interface MailboxAddress {
  address: string
  name?: string
}

/** 取 Flowmails key；没配就返回 undefined（→ 降级 dev transport）。 */
export function emailApiKey(e: EmailEnv): string | undefined {
  const key = e.EMAIL_FLOWMAILS_APIKEY
  return key?.trim() || undefined
}

/** 「这封信真的发得出去吗」 */
export function hasEmailDelivery(e: EmailEnv): boolean {
  return Boolean(emailApiKey(e))
}

/**
 * 拆 `EMAIL_FROM`，两种写法都吃：
 *
 *   `noreply@example.com`            → { address: 'noreply@example.com' }
 *   `Acme <noreply@x.dev>`   → { address: 'noreply@x.dev', name: 'Acme' }
 */
export function parseFromHeader(raw: string | undefined): MailboxAddress | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const angled = value.match(/^(.*?)<([^<>]*)>\s*$/s)
  if (!angled) return value.includes('@') ? { address: value } : undefined
  const address = angled[2].trim()
  if (!address.includes('@')) return undefined
  const name = angled[1].trim().replace(/^"(.*)"$/s, '$1').trim()
  return name ? { address, name } : { address }
}
