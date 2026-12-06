import { test, expect } from 'vitest'
import { isEmailVerificationEnabled, isEmailVerificationWanted } from './email-verification'

test('unset switch + flowmails configured = verification on (the default)', () => {
  expect(isEmailVerificationEnabled({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
})

test('unset switch + no key = off, because the link could never be delivered', () => {
  expect(isEmailVerificationEnabled({})).toBe(false)
})

test('blank AUTH_EMAIL_VERIFY reads as unset, not as "off"', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: '', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: '   ', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
})

test('explicit false turns verification off even with key configured', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'false', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(false)
})

test('off spellings are case/whitespace insensitive; on spellings stay on', () => {
  for (const v of ['FALSE', ' False ', '0', 'off', 'no']) {
    expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: v, EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(false)
  }
  for (const v of ['true', 'TRUE', '1', 'on', 'yes']) {
    expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: v, EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
  }
})

test('the switch cannot force verification ON without a key', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: '' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: '  ' })).toBe(false)
})

test('an unparseable value fails closed (on), and boot rejects it separately', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'flase', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
})

test('intent ignores key; only an explicit off withdraws it', () => {
  expect(isEmailVerificationWanted({})).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'true' })).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'flase' })).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'false' })).toBe(false)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'off' })).toBe(false)
})

test('flowmails selected + its key = verification on', () => {
  expect(isEmailVerificationEnabled({ EMAIL_PROVIDER: 'flowmails', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(true)
})

test('a half-finished switch cannot deliver, so verification stays off', () => {
  expect(isEmailVerificationEnabled({ EMAIL_PROVIDER: 'flowmails', EMAIL_FLOWMAILS_APIKEY: '  ' })).toBe(false)
})
