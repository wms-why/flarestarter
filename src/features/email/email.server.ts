import { renderEmail } from './templates'
import { createDevTransport, type SentEmail } from './dev-transport'
import {
  EMAIL_API_KEY_VAR,
  emailApiKeyFor,
  parseFromHeader,
  resolveEmailProviderId,
  type EmailEnv,
  type EmailProviderId,
  type MailboxAddress,
} from './provider'
import type { Locale } from '@/features/i18n/locale'

export interface SendEmailInput {
  to: string
  locale: Locale
  template: 'verify-email' | 'reset-password' | 'pro-activated'
  data: { url: string }
}

interface Transport {
  send(email: SentEmail): Promise<void>
}

/** 可注入 transport 的内部实现（便于测试）。 */
export async function sendEmailWith(transport: Transport, input: SendEmailInput): Promise<void> {
  const rendered = await renderEmail(input)
  await transport.send({ to: input.to, subject: rendered.subject, html: rendered.html, text: rendered.text })
}

/**
 * Flowmails 通道（`@flowmails/flowmails-sdk` v0.1）。
 */
export async function flowmailsTransport(apiKey: string, from: MailboxAddress): Promise<Transport> {
  const { Flowmails } = await import('@flowmails/flowmails-sdk')
  const client = new Flowmails({ apiKey })
  return {
    async send(email) {
      await client.send({
        from: from.address,
        fromName: from.name,
        to: email.to,
        subject: email.subject,
        text: email.text,
        html: email.html,
      })
    },
  }
}

/**
 * 按 `EMAIL_PROVIDER` 造 transport；缺配置时回落 dev transport（只打日志，绝不误发）。
 */
export async function createTransport(provider: EmailProviderId, apiKey: string, emailFrom: string | undefined): Promise<Transport> {
  const from = parseFromHeader(emailFrom)
  if (!from) return devTransport(`EMAIL_PROVIDER=${provider} but EMAIL_FROM is unset or not an address (e.g. "Support <hi@yourdomain.com>")`)
  return flowmailsTransport(apiKey, from)
}

/** 生产构建里降级路径要脱敏 */
function devTransport(reason: string): Transport {
  return createDevTransport({ redactBody: import.meta.env.PROD, reason })
}

/** 生产入口：按 `EMAIL_PROVIDER` 选服务商；对应 key 缺失则降级到控制台捕获（本地不误发）。 */
export async function sendEmail(input: SendEmailInput): Promise<void> {
  const { env } = await import('@/lib/env')
  const provider = resolveEmailProviderId(env as EmailEnv)
  const apiKey = emailApiKeyFor(provider, env as EmailEnv)
  const transport: Transport = apiKey
    ? await createTransport(provider, apiKey, env.EMAIL_FROM)
    : createDevTransport({
        redactBody: import.meta.env.PROD,
        reason: `${EMAIL_API_KEY_VAR[provider]} missing — provider "${provider}" cannot send`,
      })
  await sendEmailWith(transport, input)
}
