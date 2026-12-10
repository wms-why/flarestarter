import { test, expect } from 'vitest'
import { emailApiKey, hasEmailDelivery, parseFromHeader } from '@/features/email/provider'

test('只取 Flowmails 的 key', () => {
  expect(emailApiKey({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe('fm_x')
  expect(emailApiKey({})).toBeUndefined()
})

test('空白 key 当作没配', () => {
  expect(emailApiKey({ EMAIL_FLOWMAILS_APIKEY: '   ' })).toBeUndefined()
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: '', EMAIL_FROM: 'hi@acme.dev' })).toBe(false)
})

test('hasEmailDelivery 需要 key 和可解析的 EMAIL_FROM 两者', () => {
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'hi@acme.dev' })).toBe(true)
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'Acme <hi@acme.dev>' })).toBe(true)
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: '   ' })).toBe(false)
  expect(hasEmailDelivery({ EMAIL_FROM: 'hi@acme.dev' })).toBe(false)
  expect(hasEmailDelivery({})).toBe(false)
})

test('只有 key 没有 EMAIL_FROM 不算可投递——否则强制验证会把所有人锁在门外', () => {
  // Flowmails 没有共享测试发件人：没有合法 from 地址，每封信都会发送失败。
  // 若这里返回 true，`isEmailVerificationEnabled` 就会开启强制验证，
  // 而验证邮件永远发不出去 = 所有新用户被永久锁在验证页。
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(false)
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'Acme' })).toBe(false)
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: '<not-an-address>' })).toBe(false)
})

test('parseFromHeader 拆出裸地址与显示名', () => {
  expect(parseFromHeader('noreply@example.com')).toEqual({ address: 'noreply@example.com' })
  expect(parseFromHeader('FlareStarter <hi@example.com>')).toEqual({
    address: 'hi@example.com',
    name: 'FlareStarter',
  })
  expect(parseFromHeader('"Acme Inc" <hi@acme.dev>')).toEqual({ address: 'hi@acme.dev', name: 'Acme Inc' })
  expect(parseFromHeader('  Support <hi@acme.dev>  ')).toEqual({ address: 'hi@acme.dev', name: 'Support' })
})

test('parseFromHeader 对空/垃圾输入返回 undefined', () => {
  expect(parseFromHeader(undefined)).toBeUndefined()
  expect(parseFromHeader('')).toBeUndefined()
  expect(parseFromHeader('   ')).toBeUndefined()
  expect(parseFromHeader('FlareStarter')).toBeUndefined()
  expect(parseFromHeader('<not-an-address>')).toBeUndefined()
})
