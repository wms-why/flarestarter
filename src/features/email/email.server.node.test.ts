import { test, expect, vi } from 'vitest'
import { sendEmailWith, flowmailsTransport, createTransport } from '@/features/email/email.server'
import { createDevTransport } from '@/features/email/dev-transport'

const { flowmailsSend } = vi.hoisted(() => ({
  flowmailsSend: vi.fn(async () => ({ id: 'msg_1', status: 'queued' })),
}))

vi.mock('@flowmails/flowmails-sdk', () => ({
  Flowmails: class {
    send = flowmailsSend
  },
}))

const sample = { to: 'u@x.com', subject: 's', html: '<p>s</p>', text: 's' }

test('sendEmailWith 经 transport 发送渲染后的邮件', async () => {
  const t = createDevTransport()
  await sendEmailWith(t, { to: 'u@x.com', locale: 'en', template: 'verify-email', data: { url: 'https://app/v?t=1' } })
  expect(t.captured).toHaveLength(1)
  expect(t.captured[0].subject).toBe('Verify your email')
  expect(t.captured[0].html).toContain('https://app/v?t=1')
})

test('flowmailsTransport 把 from 拆成裸地址 + fromName', async () => {
  flowmailsSend.mockClear()
  const t = await flowmailsTransport('fm_key', { address: 'hi@acme.dev', name: 'Acme' })
  await t.send(sample)
  expect(flowmailsSend).toHaveBeenCalledWith({
    from: 'hi@acme.dev',
    fromName: 'Acme',
    to: 'u@x.com',
    subject: 's',
    text: 's',
    html: '<p>s</p>',
  })
})

test('flowmailsTransport 透传 SDK 的类型化错误', async () => {
  flowmailsSend.mockRejectedValueOnce(new Error('Validation failed: from_domain_mismatch'))
  const t = await flowmailsTransport('fm_key', { address: 'hi@acme.dev' })
  await expect(t.send(sample)).rejects.toThrow('from_domain_mismatch')
})

test('createTransport：flowmails 缺一个合法 EMAIL_FROM 就降级到 dev transport', async () => {
  flowmailsSend.mockClear()
  const t = await createTransport('flowmails', 'fm_key', 'not-an-address')
  await t.send(sample)
  expect(flowmailsSend).not.toHaveBeenCalled()
})
