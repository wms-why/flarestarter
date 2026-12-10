/**
 * The feature-flag registry: one definition per flag, one reader, two audiences.
 *
 * What matters for a flag is that every spelling the operator could reasonably
 * write behaves predictably, that the default is the safe one (off), and — for
 * the split public/admin sets — that an anonymous visitor can never see an
 * admin-only switch. These tests pin all three.
 */
import { describe, expect, test } from 'vitest'
import {
  FEATURE_FLAGS,
  assertFeatureEnabled,
  featureFlagIds,
  isFeatureEnabled,
  resolveAdminFlags,
  resolvePublicFlags,
} from './features'

describe('registry', () => {
  test('every flag declares its env key, default and visibility', () => {
    expect([...featureFlagIds].sort()).toEqual(['credits', 'rust'])
    for (const id of featureFlagIds) {
      const def = FEATURE_FLAGS[id]
      expect(def.envKey).toMatch(/^[A-Z][A-Z0-9_]*$/)
      expect(def.defaultEnabled).toBe(false)
      expect(['public', 'admin']).toContain(def.visibility)
    }
  })

  test('the two audiences are explicit: credits public, rust admin', () => {
    expect(FEATURE_FLAGS.credits.visibility).toBe('public')
    expect(FEATURE_FLAGS.rust.visibility).toBe('admin')
  })

  test('resolved sets are disjoint and keyed by `<id>Enabled`', () => {
    const env = { CREDITS_ENABLED: 'true', RUST_CORE_ENABLED: 'true' }
    expect(resolvePublicFlags(env)).toEqual({ creditsEnabled: true })
    expect(resolveAdminFlags(env)).toEqual({ rustEnabled: true })
  })
})

describe('isFeatureEnabled', () => {
  test('unset or blank is off — a fresh clone shows no optional surfaces', () => {
    expect(isFeatureEnabled('credits', {})).toBe(false)
    expect(isFeatureEnabled('rust', { RUST_CORE_ENABLED: '' })).toBe(false)
    expect(isFeatureEnabled('rust', { RUST_CORE_ENABLED: '   ' })).toBe(false)
  })

  test('accepts every truthy spelling the boot validator accepts', () => {
    for (const v of ['true', 'TRUE', 'True', '1', 'on', 'ON', 'yes', ' yes ']) {
      expect(isFeatureEnabled('credits', { CREDITS_ENABLED: v }), v).toBe(true)
    }
  })

  test('accepts every falsy spelling', () => {
    for (const v of ['false', 'FALSE', '0', 'off', 'no']) {
      expect(isFeatureEnabled('credits', { CREDITS_ENABLED: v }), v).toBe(false)
    }
  })

  test('an unrecognised value falls back to the default (off), never to "on"', () => {
    for (const v of ['ture', 'maybe', 'enabled', '2']) {
      expect(isFeatureEnabled('credits', { CREDITS_ENABLED: v }), v).toBe(false)
      expect(isFeatureEnabled('rust', { RUST_CORE_ENABLED: v }), v).toBe(false)
    }
  })

  test('reads only its own key — one flag never turns another on', () => {
    const env = { CREDITS_ENABLED: 'true' }
    expect(isFeatureEnabled('credits', env)).toBe(true)
    expect(isFeatureEnabled('rust', env)).toBe(false)
  })
})

describe('assertFeatureEnabled', () => {
  test('throws naming the env var when off', () => {
    expect(() => assertFeatureEnabled('credits', {})).toThrowError(/CREDITS_ENABLED is not enabled/)
    expect(() => assertFeatureEnabled('rust', { RUST_CORE_ENABLED: 'false' })).toThrowError(
      /RUST_CORE_ENABLED is not enabled/,
    )
  })

  test('is silent when on', () => {
    expect(() => assertFeatureEnabled('credits', { CREDITS_ENABLED: 'true' })).not.toThrow()
    expect(() => assertFeatureEnabled('rust', { RUST_CORE_ENABLED: '1' })).not.toThrow()
  })

  test('agrees with isFeatureEnabled on every input', () => {
    for (const v of [undefined, '', '  ', 'true', '1', 'on', 'yes', 'false', '0', 'off', 'no', 'ture']) {
      const env = { CREDITS_ENABLED: v }
      let threw = false
      try {
        assertFeatureEnabled('credits', env)
      } catch {
        threw = true
      }
      expect(threw, String(v)).toBe(!isFeatureEnabled('credits', env))
    }
  })
})
