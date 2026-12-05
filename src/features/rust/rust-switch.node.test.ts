import { describe, expect, test } from 'vitest'
import { assertRustEnabled, isRustEnabled } from './rust-switch'
import { parseBoolSwitch } from '@/lib/bool-switch'

describe('isRustEnabled', () => {
  test('is off by default — a clone that never installed the core renders nothing', () => {
    expect(isRustEnabled({})).toBe(false)
    expect(isRustEnabled({ RUST_CORE_ENABLED: undefined })).toBe(false)
    expect(isRustEnabled({ RUST_CORE_ENABLED: '' })).toBe(false)
    expect(isRustEnabled({ RUST_CORE_ENABLED: '   ' })).toBe(false)
  })

  test('accepts the documented truthy spellings', () => {
    for (const value of ['true', 'TRUE', '1', 'on', 'yes', ' true ']) {
      expect(isRustEnabled({ RUST_CORE_ENABLED: value }), value).toBe(true)
    }
  })

  test('everything else is off, including typos', () => {
    for (const value of ['false', '0', 'off', 'no', 'ture', 'maybe', '2']) {
      expect(isRustEnabled({ RUST_CORE_ENABLED: value }), value).toBe(false)
    }
  })

  test('agrees with the shared bool switch parser', () => {
    for (const value of ['true', '1', 'on', 'yes', 'false', 'off', '', 'ture']) {
      expect(isRustEnabled({ RUST_CORE_ENABLED: value })).toBe(parseBoolSwitch(value) === true)
    }
  })
})

describe('assertRustEnabled', () => {
  test('throws with an actionable message when off', () => {
    expect(() => assertRustEnabled({})).toThrowError(/not enabled on this deployment/)
    expect(() => assertRustEnabled({ RUST_CORE_ENABLED: 'false' })).toThrowError(
      /not enabled on this deployment/,
    )
  })

  test('is a no-op when on', () => {
    expect(() => assertRustEnabled({ RUST_CORE_ENABLED: 'true' })).not.toThrow()
  })
})
