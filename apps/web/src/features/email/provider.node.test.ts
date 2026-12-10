import { test, expect } from 'vitest'
import { emailApiKey, hasEmailDelivery, parseFromHeader } from '@/features/email/provider'

test('只取 Flowmails 的 key', () => {
  expect(emailApiKey({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe('fm_x')
  expect(emailApiKey({})).toBeUndefined()
})

test('空白 key 当作没配', () => {
  expect(emailApiKey({ EMAIL_FLOWMAILS_APIKEY: '   ' })).toBeUndefined()
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: '' })).toBe(false)
})

test('hasEmailDelivery 只看 Flowmails key', () => {
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
  expect(hasEmailDelivery({})).toBe(false)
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
