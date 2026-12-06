/**
 * 邮件服务商：仅支持 Flowmails。
 *
 * 原本支持 Resend / Flowmails 双服务商切换，现已去掉 Resend 集成，
 * Flowmails 成为唯一通道。`EMAIL_PROVIDER` 仍保留为兼容字段，但只认
 * `flowmails`（大小写不敏感）；未设置或未知值均回落到 flowmails。
 *
 * 纯函数、无 `cloudflare:workers` 依赖，所以 `email-verification.ts` 与
 * `env-validate.ts` 都能直接复用同一套判定，不会各自再实现一遍。
 */

import { APP_NAME } from '@/lib/brand'

/** 支持的服务商 id。 */
export const EMAIL_PROVIDERS = ['flowmails'] as const

export type EmailProviderId = (typeof EMAIL_PROVIDERS)[number]

/** 默认服务商。 */
export const DEFAULT_EMAIL_PROVIDER: EmailProviderId = 'flowmails'

/** 每个服务商的 API Key 环境变量名。 */
export const EMAIL_API_KEY_VAR: Record<EmailProviderId, string> = {
  flowmails: 'EMAIL_FLOWMAILS_APIKEY',
}

export interface EmailEnv {
  /** 服务商开关：留空 = `flowmails`。 */
  EMAIL_PROVIDER?: string
  RESEND_API_KEY?: string
  EMAIL_FLOWMAILS_APIKEY?: string
  EMAIL_FROM?: string
}

/** 发件人：地址 + 可选显示名。Flowmails 要求 `from` 是纯地址，显示名走 `fromName`。 */
export interface MailboxAddress {
  address: string
  name?: string
}

/** 解析 `EMAIL_PROVIDER`。空白/未知 → flowmails。 */
export function resolveEmailProviderId(e: EmailEnv): EmailProviderId {
  const raw = e.EMAIL_PROVIDER?.trim().toLowerCase()
  return (EMAIL_PROVIDERS as readonly string[]).includes(raw ?? '') ? (raw as EmailProviderId) : DEFAULT_EMAIL_PROVIDER
}

/** 取所选服务商的 key；没配就返回 undefined（→ 降级 dev transport）。 */
export function emailApiKeyFor(_provider: EmailProviderId, e: EmailEnv): string | undefined {
  const key = e.EMAIL_FLOWMAILS_APIKEY
  return key?.trim() || undefined
}

/** 「这封信真的发得出去吗」 */
export function hasEmailDelivery(e: EmailEnv): boolean {
  return Boolean(emailApiKeyFor(resolveEmailProviderId(e), e))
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

// 保留旧导出名，避免下游/旧测试引用时直接炸；不再使用。
export const DEFAULT_RESEND_FROM = `${APP_NAME} <onboarding@resend.dev>`
