import { test, expect } from 'vitest'
import { isEmailVerificationEnabled, isEmailVerificationWanted } from './email-verification'

/** A sendable configuration: key **and** a parsable from address. */
const MAIL = { EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'hi@acme.dev' }

test('unset switch + flowmails configured = verification on (the default)', () => {
  expect(isEmailVerificationEnabled(MAIL)).toBe(true)
})

test('unset switch + no key = off, because the link could never be delivered', () => {
  expect(isEmailVerificationEnabled({})).toBe(false)
})

test('blank AUTH_EMAIL_VERIFY reads as unset, not as "off"', () => {
  expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: '' })).toBe(true)
  expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: '   ' })).toBe(true)
})

test('explicit false turns verification off even with key configured', () => {
  expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: 'false' })).toBe(false)
})

test('off spellings are case/whitespace insensitive; on spellings stay on', () => {
  for (const v of ['FALSE', ' False ', '0', 'off', 'no']) {
    expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: v })).toBe(false)
  }
  for (const v of ['true', 'TRUE', '1', 'on', 'yes']) {
    expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: v })).toBe(true)
  }
})

test('the switch cannot force verification ON without a key', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: '', EMAIL_FROM: 'hi@acme.dev' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: '  ', EMAIL_FROM: 'hi@acme.dev' })).toBe(false)
})

test('an unparseable value fails closed (on), and boot rejects it separately', () => {
  expect(isEmailVerificationEnabled({ ...MAIL, AUTH_EMAIL_VERIFY: 'flase' })).toBe(true)
})

test('a key without a usable EMAIL_FROM does NOT enable enforcement', () => {
  // The lockout bug: key present, sender missing. Flowmails would reject every
  // send, so enforcing verification would trap each new signup on the
  // "check your inbox" page forever. Deliverability therefore requires both.
  expect(isEmailVerificationEnabled({ EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: 'fm_x' })).toBe(false)
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'Acme' })).toBe(false)
})

test('intent ignores key; only an explicit off withdraws it', () => {
  expect(isEmailVerificationWanted({})).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'true' })).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'flase' })).toBe(true)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'false' })).toBe(false)
  expect(isEmailVerificationWanted({ AUTH_EMAIL_VERIFY: 'off' })).toBe(false)
})

test('a half-finished switch cannot deliver, so verification stays off', () => {
  expect(isEmailVerificationEnabled({ AUTH_EMAIL_VERIFY: 'true', EMAIL_FLOWMAILS_APIKEY: '  ' })).toBe(false)
})
