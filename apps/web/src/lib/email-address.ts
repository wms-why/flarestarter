/**
 * 邮件环境值的纯解析器 —— 从 `features/email/provider.ts` 抽出来的那一半。
 *
 * 为什么在 `lib/`：`lib/env-validate.ts` 需要「这个 key 配了吗」「EMAIL_FROM
 * 解析得出地址吗」来给出启动期警告，而 `lib → features` 是反向依赖（`lib` 是
 * 底座，`features` 才允许依赖它）。所以纯函数下沉到这里，`provider.ts` 原样
 * 重新导出——**对外入口不变**，`EMAIL_FLOWMAILS_APIKEY` 的查找仍然只有一个实现。
 *
 * 这里不许 import 任何 `cloudflare:workers` 相关模块：env 校验是 node 可测的
 * 纯路径（见 `env-validate.node.test.ts`）。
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
