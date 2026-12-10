import { test, expect, vi } from 'vitest'
import { validateEnv } from './env-validate'

const SECRET = 'x'.repeat(32)
const ok = { BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: 'https://app.example.com' }
/** A fully configured mail install: Flowmails key + a sender on its bound domain. */
const MAIL_OK = { EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'Support <hi@acme.dev>' }

test('a minimal valid env has no errors or warnings', () => {
  expect(validateEnv(ok)).toEqual({ errors: [], warnings: [] })
})

test('missing core vars are errors', () => {
  const r = validateEnv({})
  expect(r.errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining('BETTER_AUTH_SECRET'),
      expect.stringContaining('BETTER_AUTH_URL'),
    ]),
  )
})

test('short secret and bad url are errors', () => {
  const r = validateEnv({ BETTER_AUTH_SECRET: 'tooshort', BETTER_AUTH_URL: 'not a url' })
  expect(r.errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining('at least 32'),
      expect.stringContaining('valid absolute URL'),
    ]),
  )
})

test('half an OAuth pair is an error; a full pair is fine', () => {
  expect(validateEnv({ ...ok, GOOGLE_CLIENT_ID: 'id' }).errors).toEqual([
    expect.stringContaining('Google OAuth'),
  ])
  expect(validateEnv({ ...ok, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' }).errors).toEqual([])
})

test('half a Turnstile pair is an error; a full pair is fine', () => {
  expect(validateEnv({ ...ok, TURNSTILE_SITE_KEY: 'k' }).errors).toEqual([
    expect.stringContaining('Turnstile'),
  ])
  expect(validateEnv({ ...ok, TURNSTILE_SITE_KEY: 'k', TURNSTILE_SECRET_KEY: 's' }).errors).toEqual([])
})

test('Stripe key without webhook secret is an error', () => {
  const r = validateEnv({ ...ok, STRIPE_SECRET_KEY: 'sk_test' })
  expect(r.errors).toEqual([expect.stringContaining('STRIPE_WEBHOOK_SECRET')])
  // Product ids now live in plans.config.ts, so there is no env-side price-id warning.
  expect(r.warnings).toEqual([])
})

// ── CREDITS_ENABLED ────────────────────────────────────────────────────────
test('a boolean-ish CREDITS_ENABLED is accepted', () => {
  for (const v of ['true', 'false', 'TRUE', '0', 'on', 'off', 'yes', 'no']) {
    expect(validateEnv({ ...ok, CREDITS_ENABLED: v }).errors).toEqual([])
  }
})

test('an unset or blank CREDITS_ENABLED stays silent', () => {
  expect(validateEnv({ ...ok, ...MAIL_OK, CREDITS_ENABLED: '' })).toEqual({
    errors: [],
    warnings: [],
  })
})

test('a typo in CREDITS_ENABLED fails startup instead of silently hiding the feature', () => {
  const r = validateEnv({ ...ok, ...MAIL_OK, CREDITS_ENABLED: 'flase' })
  expect(r.errors).toEqual([expect.stringContaining('CREDITS_ENABLED must be true or false')])
})

// ── AUTH_EMAIL_VERIFY ──────────────────────────────────────────────────────
test('a boolean-ish AUTH_EMAIL_VERIFY is accepted', () => {
  for (const v of ['true', 'false', 'TRUE', '0', 'on', 'off', 'yes', 'no']) {
    expect(validateEnv({ ...ok, AUTH_EMAIL_VERIFY: v }).errors).toEqual([])
  }
})

test('an unset or blank AUTH_EMAIL_VERIFY stays silent', () => {
  expect(validateEnv({ ...ok, ...MAIL_OK })).toEqual({ errors: [], warnings: [] })
  expect(validateEnv({ ...ok, ...MAIL_OK, AUTH_EMAIL_VERIFY: '' })).toEqual({
    errors: [],
    warnings: [],
  })
})

test('a typo in AUTH_EMAIL_VERIFY fails startup instead of silently meaning "on"', () => {
  const r = validateEnv({ ...ok, ...MAIL_OK, AUTH_EMAIL_VERIFY: 'flase' })
  expect(r.errors).toEqual([expect.stringContaining('AUTH_EMAIL_VERIFY must be true or false')])
})

test('AUTH_EMAIL_VERIFY=true with no key warns — the switch cannot force it on', () => {
  const r = validateEnv({ ...ok, AUTH_EMAIL_VERIFY: 'true' })
  expect(r.errors).toEqual([])
  expect(r.warnings.some((w) => w.includes('AUTH_EMAIL_VERIFY') && w.includes('EMAIL_FLOWMAILS_APIKEY'))).toBe(true)
})

test('AUTH_EMAIL_VERIFY=false with no mail key is exactly what was asked for — no warning', () => {
  const r = validateEnv({ ...ok, AUTH_EMAIL_VERIFY: 'false' })
  expect(r).toEqual({ errors: [], warnings: [] })
})

// ── email (Flowmails) ──────────────────────────────────────────────────────
test('a fully configured Flowmails install is clean', () => {
  expect(validateEnv({ ...ok, ...MAIL_OK })).toEqual({ errors: [], warnings: [] })
  expect(validateEnv({ ...ok, ...MAIL_OK, AUTH_EMAIL_VERIFY: 'true' })).toEqual({ errors: [], warnings: [] })
})

test('a key without EMAIL_FROM warns — Flowmails has no shared test sender', () => {
  const r = validateEnv({ ...ok, EMAIL_FLOWMAILS_APIKEY: 'fm_x' })
  expect(r.errors).toEqual([])
  expect(r.warnings.some((w) => w.includes('EMAIL_FROM'))).toBe(true)
  // A garbage sender is the same failure, not a sendable address.
  expect(validateEnv({ ...ok, EMAIL_FLOWMAILS_APIKEY: 'fm_x', EMAIL_FROM: 'Acme' }).warnings
    .some((w) => w.includes('EMAIL_FROM'))).toBe(true)
})

test('the AUTH_EMAIL_VERIFY warning names the Flowmails key', () => {
  const r = validateEnv({ ...ok, AUTH_EMAIL_VERIFY: 'true', EMAIL_FROM: 'hi@acme.dev' })
  expect(r.warnings.some((w) => w.includes('AUTH_EMAIL_VERIFY') && w.includes('EMAIL_FLOWMAILS_APIKEY'))).toBe(true)
})

test('an unset key stays silent even with EMAIL_FROM present', () => {
  expect(validateEnv({ ...ok, EMAIL_FROM: 'hi@acme.dev' })).toEqual({ errors: [], warnings: [] })
})

test('assertEnvOnce keeps throwing on EVERY call while the env is invalid', async () => {
  // Regression: the memo flag must not be set before validation, or only the
  // first request per isolate fails and the rest serve with a broken env.
  vi.resetModules()
  vi.doMock('./env', () => ({ env: {} })) // missing all core vars → hard errors
  const { assertEnvOnce } = await import('./env-validate')
  await expect(assertEnvOnce()).rejects.toThrow('Invalid environment configuration')
  await expect(assertEnvOnce()).rejects.toThrow('Invalid environment configuration')
  vi.doUnmock('./env')
})

test('assertEnvOnce passes and memoizes on a valid env', async () => {
  vi.resetModules()
  vi.doMock('./env', () => ({ env: { BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: 'https://app.example.com' } }))
  const { assertEnvOnce } = await import('./env-validate')
  await expect(assertEnvOnce()).resolves.toBeUndefined()
  await expect(assertEnvOnce()).resolves.toBeUndefined()
  vi.doUnmock('./env')
})

test('Stripe fully configured is clean', () => {
  const r = validateEnv({
    ...ok,
    STRIPE_SECRET_KEY: 'sk_test',
    STRIPE_WEBHOOK_SECRET: 'whsec',
    STRIPE_PRICE_PRO_MONTHLY: 'price_123',
  })
  expect(r).toEqual({ errors: [], warnings: [] })
})

// ── Billing providers ──────────────────────────────────────────────────────
const STRIPE_OK = { STRIPE_SECRET_KEY: 'sk_test_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' }
const CREEM = { CREEM_API_KEY: 'k', CREEM_WEBHOOK_SECRET: 's' }
const PAYPAL = { PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 'sec', PAYPAL_WEBHOOK_ID: 'WH-1' }
const WAFFO = { WAFFO_MERCHANT_ID: 'MER_1', WAFFO_PRIVATE_KEY: 'pem', WAFFO_WEBHOOK_PUBLIC_KEY: 'pub' }

test('a fully configured provider produces no errors and no warnings', () => {
  const all = { ...CREEM, ...PAYPAL, ...WAFFO, ...STRIPE_OK }
  const r = validateEnv({ ...ok, ...all, BILLING_PROVIDERS: 'creem,paypal,waffo,stripe' }, { configuredProviders: ['creem', 'paypal', 'waffo', 'stripe'] })
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual([])
})

test('a half-configured pair is a hard error once the vendor is listed', () => {
  expect(validateEnv({ ...ok, CREEM_API_KEY: 'k', BILLING_PROVIDERS: 'creem' }).errors.join())
    .toContain('Creem: set both CREEM_API_KEY and CREEM_WEBHOOK_SECRET')
  expect(validateEnv({ ...ok, PAYPAL_CLIENT_ID: 'id', BILLING_PROVIDERS: 'paypal' }).errors.join())
    .toContain('PayPal: set both PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET')
  expect(validateEnv({ ...ok, WAFFO_MERCHANT_ID: 'MER_1', BILLING_PROVIDERS: 'waffo' }).errors.join())
    .toContain('Waffo Pancake: set both WAFFO_MERCHANT_ID and WAFFO_WEBHOOK_PUBLIC_KEY')
})

test('PayPal without a webhook id is incomplete, not an error — it just cannot be used', () => {
  // It would mint checkouts but never record completions, so it must not appear
  // at checkout; that is a warning, not a boot failure.
  const r = validateEnv({ ...ok, PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 'sec', BILLING_PROVIDERS: 'paypal' })
  expect(r.errors).toEqual([])
  expect(r.warnings.some((w) => w.includes('PAYPAL_WEBHOOK_ID'))).toBe(true)
})

test('the base64 private key satisfies Waffo on its own', () => {
  const r = validateEnv({ ...ok, WAFFO_MERCHANT_ID: 'MER_1', WAFFO_WEBHOOK_PUBLIC_KEY: 'pub', WAFFO_PRIVATE_KEY_BASE64: 'cGVt' })
  expect(r.errors).toEqual([])
})

test('a half-set credential pair is a hard error, matching the OAuth rules', () => {
  // Consistent with GOOGLE_*/GITHUB_*: half a pair is always a misconfiguration,
  // so it fails fast rather than silently disappearing from checkout.
  const r = validateEnv({ ...ok, BILLING_PROVIDERS: 'creem', CREEM_API_KEY: 'k' })
  expect(r.errors).toEqual([expect.stringContaining('Creem: set both CREEM_API_KEY and CREEM_WEBHOOK_SECRET')])
})

test('an enabled provider with no secrets at all warns instead of failing startup', () => {
  const r = validateEnv({ ...ok, BILLING_PROVIDERS: 'paypal' })
  expect(r.errors).toEqual([])
  expect(r.warnings.some((w) => w.includes('"paypal"') && w.includes('PAYPAL_CLIENT_ID') && w.includes('PAYPAL_WEBHOOK_ID'))).toBe(true)
})

test('waffo named in BILLING_PROVIDERS reports its key pair under either encoding', () => {
  const r = validateEnv({ ...ok, BILLING_PROVIDERS: 'waffo' })
  expect(r.warnings.some((w) => w.includes('"waffo"') && w.includes('WAFFO_MERCHANT_ID'))).toBe(true)
  expect(r.warnings.some((w) => w.includes('WAFFO_PRIVATE_KEY_BASE64'))).toBe(true)
})

test('an unset BILLING_PROVIDERS does not warn about unconfigured vendors', () => {
  // Unset means "all of them, each still secret-gated" — auditing that default
  // would fire on every fresh install and make the warnings meaningless.
  const r = validateEnv({ ...ok, ...STRIPE_OK })
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual([])
})

test('a fully provisioned default env stays silent', () => {
  const r = validateEnv({ ...ok, ...STRIPE_OK, ...CREEM, ...PAYPAL, ...WAFFO }, { configuredProviders: ['stripe', 'creem', 'paypal', 'waffo'] })
  expect(r.errors).toEqual([])
  expect(r.warnings).toEqual([])
})

// ── plan-registry gating ───────────────────────────────────────────────────
// Judging every billing vendor unconditionally would hard-crash boot for an
// operator who set CREEM_API_KEY long ago and never enabled Creem — the exact
// opposite of the repo's graceful-degradation rule.
test('a half-set credential pair does NOT fail startup unless the provider is listed', () => {
  const off = validateEnv({ ...ok, CREEM_API_KEY: 'k', PAYPAL_CLIENT_ID: 'id' })
  expect(off.errors).toEqual([])

  const on = validateEnv({ ...ok, CREEM_API_KEY: 'k', BILLING_PROVIDERS: 'creem' })
  expect(on.errors.join()).toContain('Creem: set both')
})

test('BILLING_PROVIDERS=waffo does not drag in creem/paypal pair errors', () => {
  const r = validateEnv({ ...ok, CREEM_API_KEY: 'k', PAYPAL_CLIENT_ID: 'id', BILLING_PROVIDERS: 'waffo' })
  expect(r.errors).toEqual([])
})

test('a configured provider with no product ids warns — this is how a charged-but-ungranted sale gets caught', () => {
  const r = validateEnv(
    { ...ok, ...STRIPE_OK, BILLING_PROVIDERS: 'stripe' },
    { configuredProviders: ['creem', 'paypal'] },
  )
  expect(r.errors).toEqual([])
  expect(r.warnings.some((w) => w.includes('"stripe"') && w.includes('no product ids'))).toBe(true)
})

test('a configured provider WITH product ids stays silent', () => {
  const r = validateEnv(
    { ...ok, ...STRIPE_OK, BILLING_PROVIDERS: 'stripe' },
    { configuredProviders: ['stripe'] },
  )
  expect(r.warnings).toEqual([])
})

test('a listed provider that is merely unconfigured does not also get the product-ids warning', () => {
  // Missing secrets is the warning; "no product ids" only applies once the
  // secrets are there and the mistake is somewhere else entirely.
  const r = validateEnv({ ...ok, BILLING_PROVIDERS: 'stripe' }, { configuredProviders: ['stripe'] })
  expect(r.warnings).toHaveLength(1)
  expect(r.warnings[0]).toContain('STRIPE_SECRET_KEY')
  expect(r.warnings[0]).not.toContain('product ids')
})

// ── RUST_CORE_* ─────────────────────────────────────────────────────────────
const RUST_SECRET = 'a'.repeat(32)

test('an unset or blank RUST_CORE_ENABLED stays silent', () => {
  expect(validateEnv({ ...ok, RUST_CORE_ENABLED: '' }).errors).toEqual([])
  expect(validateEnv(ok).errors).toEqual([])
})

test('a fully configured Rust core is accepted', () => {
  expect(
    validateEnv({
      ...ok,
      RUST_CORE_ENABLED: 'true',
      RUST_CORE_BASE_URL: 'http://flarestarter-core.internal:8080',
      RUST_CORE_HMAC_SECRET: RUST_SECRET,
    }).errors,
  ).toEqual([])
})

test('RUST_CORE_ENABLED=true without an address or secret fails startup', () => {
  const r = validateEnv({ ...ok, RUST_CORE_ENABLED: 'true' })
  expect(r.errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining('RUST_CORE_BASE_URL is required'),
      expect.stringContaining('RUST_CORE_HMAC_SECRET must be at least 32 characters'),
    ]),
  )
})

test('the transport mode must be one of the three spellings', () => {
  const base = {
    ...ok,
    RUST_CORE_ENABLED: 'true',
    RUST_CORE_BASE_URL: 'http://flarestarter-core.internal:8080',
    RUST_CORE_HMAC_SECRET: RUST_SECRET,
  }
  for (const RUST_CORE_TRANSPORT of ['auto', 'binding', 'http', ' HTTP ']) {
    expect(validateEnv({ ...base, RUST_CORE_TRANSPORT }).errors).toEqual([])
  }
  // "bindng" reading as auto is the failure mode: it works until the binding
  // is gone, then takes the public path without anyone noticing.
  const r = validateEnv({ ...base, RUST_CORE_TRANSPORT: 'bindng' })
  expect(r.errors).toEqual(
    expect.arrayContaining([expect.stringContaining('must be auto, binding or http')]),
  )
})

test('an Access service token is all-or-nothing', () => {
  const base = {
    ...ok,
    RUST_CORE_ENABLED: 'true',
    RUST_CORE_BASE_URL: 'https://core.example.com',
    RUST_CORE_HMAC_SECRET: RUST_SECRET,
    RUST_CORE_TRANSPORT: 'http',
  }
  expect(
    validateEnv({
      ...base,
      RUST_CORE_ACCESS_CLIENT_ID: 'id.access',
      RUST_CORE_ACCESS_CLIENT_SECRET: 'secret',
    }).errors,
  ).toEqual([])
  for (const half of [
    { RUST_CORE_ACCESS_CLIENT_ID: 'id.access' },
    { RUST_CORE_ACCESS_CLIENT_SECRET: 'secret' },
  ]) {
    expect(validateEnv({ ...base, ...half }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('set both')]),
    )
  }
})

test('a non-URL or short secret is refused when the switch is on', () => {
  const r = validateEnv({
    ...ok,
    RUST_CORE_ENABLED: 'true',
    RUST_CORE_BASE_URL: 'flarestarter-core.internal',
    RUST_CORE_HMAC_SECRET: 'short',
  })
  expect(r.errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining('must be an absolute http(s) URL'),
      expect.stringContaining('at least 32'),
    ]),
  )
})

test('a typo in RUST_CORE_ENABLED fails startup rather than silently staying off', () => {
  expect(validateEnv({ ...ok, RUST_CORE_ENABLED: 'yes please' }).errors).toEqual([
    expect.stringContaining('RUST_CORE_ENABLED must be true or false'),
  ])
})

// ---------------------------------------------------------------------------
// Vendor mode switches and the provider roster
// ---------------------------------------------------------------------------

test('a vendor mode switch only accepts the value that vendor actually reads', () => {
  // Each vendor spells "production" differently, and blank is sandbox/test.
  const accepted: Record<string, string[]> = {
    WAFFO_ENV: ['test', 'prod'],
    CREEM_ENV: ['test', 'live'],
    PAYPAL_ENV: ['sandbox', 'live'],
    DODO_ENV: ['test', 'live'],
  }
  for (const [key, values] of Object.entries(accepted)) {
    for (const value of values) {
      expect(validateEnv({ ...ok, [key]: value }).errors, `${key}=${value}`).toEqual([])
    }
    // The blanket default — a blank switch — is always fine.
    expect(validateEnv({ ...ok, [key]: '' }).errors, `${key}=blank`).toEqual([])
  }
})

test('the other vendor’s spelling of production is refused, not silently sandboxed', () => {
  // `CREEM_ENV=prod` reads as test mode in creem.ts (it only looks for "live"),
  // so it must fail startup instead of quietly never charging anyone.
  expect(validateEnv({ ...ok, CREEM_ENV: 'prod' }).errors).toEqual([
    expect.stringContaining('CREEM_ENV must be test or live'),
  ])
  expect(validateEnv({ ...ok, PAYPAL_ENV: 'prod' }).errors).toEqual([
    expect.stringContaining('PAYPAL_ENV must be sandbox or live'),
  ])
  expect(validateEnv({ ...ok, DODO_ENV: 'production' }).errors).toEqual([
    expect.stringContaining('DODO_ENV must be test or live'),
  ])
  expect(validateEnv({ ...ok, WAFFO_ENV: 'live' }).errors).toEqual([
    expect.stringContaining('WAFFO_ENV must be test or prod'),
  ])
})

test('a misspelled BILLING_PROVIDERS token is an error, not a missing button', () => {
  expect(validateEnv({ ...ok, BILLING_PROVIDERS: 'stripe, paypall' }).errors).toEqual([
    expect.stringContaining('unknown vendor(s): paypall'),
  ])
  // Every real vendor in any order and spacing still passes.
  expect(validateEnv({ ...ok, BILLING_PROVIDERS: 'stripe,dodo , paypal' }).errors).toEqual([])
})

test('RUST_CORE_TIMEOUT_MS must be a positive integer at least 100', () => {
  for (const bad of ['10s', '-1', '0', '10.5', '99']) {
    expect(validateEnv({ ...ok, RUST_CORE_TIMEOUT_MS: bad }).errors, bad).toEqual([
      expect.stringContaining('RUST_CORE_TIMEOUT_MS must be a positive integer'),
    ])
  }
  for (const good of ['100', '10000', '60000']) {
    expect(validateEnv({ ...ok, RUST_CORE_TIMEOUT_MS: good }).errors, good).toEqual([])
  }
  // Unset stays unset (the client falls back to its default).
  expect(validateEnv({ ...ok, RUST_CORE_TIMEOUT_MS: '' }).errors).toEqual([])
})
