/**
 * 邮件服务商：仅支持 Flowmails。
 *
 * 单一通道，没有服务商开关：配了 `EMAIL_FLOWMAILS_APIKEY` 就真发，没配就降级到
 * console transport（见 `email.server.ts`）。这条「缺 key → 功能关闭」的规则与
 * 其它可选集成一致，见 AGENTS.md。
 *
 * 纯函数、无 `cloudflare:workers` 依赖，所以 `email-verification.ts` 与
 * `env-validate.ts` 都能直接复用同一套判定，不会各自再实现一遍。
 *
 * 解析器与 key 查找的**实现**在 `@/lib/email-address`（`lib/env-validate.ts`
 * 也要用，而 `lib → features` 是反向依赖）。这里原样重新导出，本文件仍是
 * 「邮件环境值看哪里」的唯一入口：要扩展就改 `lib/email-address.ts`，别在
 * 调用点分支。
 */
export {
  EMAIL_API_KEY_VAR,
  emailApiKey,
  hasEmailDelivery,
  parseFromHeader,
  type EmailEnv,
  type MailboxAddress,
} from '@/lib/email-address'
