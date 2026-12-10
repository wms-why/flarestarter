export interface SentEmail {
  to: string
  subject: string
  html: string
  text: string
}

export interface DevTransport {
  captured: SentEmail[]
  send(email: SentEmail): Promise<void>
}

export interface DevTransportOptions {
  redactBody?: boolean
  /** 降级原因，写进控制台那一行——否则运维只看到「没发」，不知道为什么没发。 */
  reason?: string
}

/** 本地/测试用：捕获邮件并把链接打印到控制台，绝不真发。
 *  redactBody：生产构建缺发信 key 的降级路径——verify/reset 链接等同账号接管
 *  凭证，不许进生产日志，只留一条可观测的告警。
 *
 *  这里是全仓**唯一**允许直接 `console.*` 的地方（`dev-transport` 的人读输出比
 *  JSON 行有用得多）；其余代码走 `@/lib/logger` / `src/server/error-reporting`。 */
export function createDevTransport(opts?: DevTransportOptions): DevTransport {
  const captured: SentEmail[] = []
  return {
    captured,
    async send(email) {
      captured.push(email)
      if (opts?.redactBody) {
        console.warn(`[dev-email] ${opts.reason ?? 'no email provider configured'} — email NOT delivered: → ${email.to} | ${email.subject}`)
      } else {
        console.log(`\n[dev-email] → ${email.to} | ${email.subject}\n${email.text}\n`)
      }
    },
  }
}