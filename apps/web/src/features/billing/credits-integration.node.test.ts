/**
 * Credits ↔ billing seam tests (node pool, no D1).
 *
 * Slice A owns the pure credits core; this file covers the *billing* side of
 * the boundary: how an inbound vendor event is routed when the product it
 * references is a credit pack.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { classifyPurchase } from '@/features/credits/credits.core'
import { creditPacks } from '@/features/credits/credit-packs'

// The shipped packs have all-empty product ids, so a test that needs a
// configured pack pins one for the duration. `withPackProduct` restores it, and
// `afterEach` re-asserts the invariant so a failed assertion inside a test can
// never leak a mutated pack into the next one (module-level singletons are
// shared across every test file in the node pool).
const SHIPPED_PRODUCT_IDS = creditPacks.map((p) => ({ id: p.id, productIds: { ...p.productIds } }))

afterEach(() => {
  for (const shipped of SHIPPED_PRODUCT_IDS) {
    const pack = creditPacks.find((p) => p.id === shipped.id)
    if (!pack) continue
    for (const [provider, productId] of Object.entries(shipped.productIds)) {
      pack.productIds[provider as keyof typeof pack.productIds] = productId
    }
  }
})

function withPackProduct<T extends 'creem' | 'waffo' | 'paypal' | 'dodo'>(
  packId: string,
  provider: T,
  productId: string,
  fn: () => void,
): void {
  const pack = creditPacks.find((p) => p.id === packId)!
  const original = pack.productIds[provider]
  pack.productIds[provider] = productId
  try {
    fn()
  } finally {
    pack.productIds[provider] = original
  }
}

describe('credits-integration: classifyPurchase across providers', () => {
  test('a configured credit-pack product id classifies as credits for every provider', () => {
    for (const [provider, productId] of [
      ['creem', 'creem_starter'],
      ['waffo', 'waffo_starter'],
      ['paypal', 'CRED-starter'],
    ] as const) {
      withPackProduct('starter', provider, productId, () => {
        const result = classifyPurchase(provider, productId)
        expect(result.kind).toBe('credits')
        if (result.kind === 'credits') expect(result.pack.id).toBe('starter')
      })
    }
  })

  test('a non-pack product id classifies as lifetime for every provider', () => {
    expect(classifyPurchase('creem', 'prod_pro')).toEqual({ kind: 'lifetime' })
    expect(classifyPurchase('waffo', 'waffo_pro')).toEqual({ kind: 'lifetime' })
    expect(classifyPurchase('paypal', 'P-ABC')).toEqual({ kind: 'lifetime' })
  })
})
