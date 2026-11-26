import { test, expect } from 'vitest'
import {
  emailApiKeyFor,
  hasEmailDelivery,
  parseFromHeader,
  resolveEmailProviderId,
} from '@/features/email/provider'

test('不设 EMAIL_PROVIDER 默认 flowmails', () => {
  expect(resolveEmailProviderId({})).toBe('flowmails')
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: '' })).toBe('flowmails')
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: '   ' })).toBe('flowmails')
})

test('EMAIL_PROVIDER 大小写/空格不敏感，认得 flowmails', () => {
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: 'flowmails' })).toBe('flowmails')
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: ' FlowMails ' })).toBe('flowmails')
})

test('未知服务商回落 flowmails', () => {
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: 'flowmail' })).toBe('flowmails')
  expect(resolveEmailProviderId({ EMAIL_PROVIDER: 'sendgrid' })).toBe('flowmails')
})

test('只取 flowmails 的 key', () => {
  const env = { EMAIL_FLOWMAILS_APIKEY: 'fm_x' }
  expect(emailApiKeyFor('flowmails', env)).toBe('fm_x')
  expect(emailApiKeyFor('flowmails', { RESEND_API_KEY: 're_x' })).toBeUndefined()
})

test('空白 key 当作没配', () => {
  expect(emailApiKeyFor('flowmails', { EMAIL_FLOWMAILS_APIKEY: '   ' })).toBeUndefined()
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: '' })).toBe(false)
})

test('hasEmailDelivery 跟着所选服务商走', () => {
  expect(hasEmailDelivery({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
  expect(hasEmailDelivery({ EMAIL_PROVIDER: 'flowmails', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
  expect(hasEmailDelivery({ EMAIL_PROVIDER: 'flowmails', RESEND_API_KEY: 're_x' })).toBe(false)
})

test('parseFromHeader 拆出裸地址与显示名', () => {
  expect(parseFromHeader('noreply@example.com')).toEqual({ address: 'noreply@example.com' })
  expect(parseFromHeader('FlareStarter <onboarding@resend.dev>')).toEqual({
    address: 'onboarding@resend.dev',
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
