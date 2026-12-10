/**
 * Fail-fast environment validation via a zod schema.
 *
 * The schema is the single source of truth for what a valid env looks like;
 * `Env` is inferred from it, so the shape and the types never drift. Conditional
 * rules (OAuth pairs, Stripe webhook secret) live in `superRefine`. Soft advice
 * that shouldn't block startup (e.g. Stripe key but no price ids) is returned as
 * `warnings`, since zod issues are all hard errors.
 *
 * `validateEnv` is pure (unit-tested in the node pool); `assertEnvOnce` runs it
 * once per isolate from the server entry — `env` is imported lazily there so the
 * pure path stays importable where `cloudflare:workers` can't resolve.
 */
import { z } from 'zod'
import { PROVIDER_IDS } from './billing-providers'
import { parseBoolSwitch } from './bool-switch'
import { createLogger } from './logger'
// Pure helpers in the same layer (`lib/`): importing them from
// `@/features/email/provider` would make this module depend on a feature,
// which is the wrong direction (lib is the base, features may import it).
import { EMAIL_API_KEY_VAR, emailApiKey, hasEmailDelivery, parseFromHeader } from './email-address'

/** Wrangler declares unset vars as "" — treat empty/whitespace as absent. */
const optional = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().optional(),
)

/**
 * Vendor ids this build can sell through.
 *
 * Re-exported from `src/lib/billing-providers.ts` — the single roster shared by
 * the billing catalog, the credits pack table and this module. `lib` never
 * imports `features`, so the constant had to move down rather than be copied
 * here; `providers/catalog.node.test.ts` still pins the two entry points to the
 * same list.
 */
export const KNOWN_BILLING_PROVIDERS = PROVIDER_IDS

/**
 * The shape half of the schema, before the cross-field rules.
 *
 * Split from `envSchema` so the key list can be read at runtime: the
 * `env-parity.node.test.ts` gate compares it with `.dev.vars.example` and
 * `wrangler.example.jsonc`, and that must not depend on parsing source text.
 */
const envObject = z.object({
  // Core — the app cannot function without these.
  BETTER_AUTH_SECRET: z
    .string({ error: 'BETTER_AUTH_SECRET is required' })
    .min(32, 'BETTER_AUTH_SECRET must be at least 32 characters'),
  BETTER_AUTH_URL: z.url({ error: 'BETTER_AUTH_URL must be a valid absolute URL' }),

  // 邮件：Flowmails 是唯一通道。EMAIL_FROM 需是该 key 绑定域名下的地址。
  EMAIL_FLOWMAILS_APIKEY: optional,
  EMAIL_FROM: optional,
  // Sign-up 邮箱验证开关，默认 true；"false" 让注册用户直接进后台。
  // 值是校验过的布尔字面量，解析见 features/auth/email-verification.ts。
  AUTH_EMAIL_VERIFY: optional,
  // 积分系统总开关，默认 false（关）：不显示任何积分页面/导航/文案。
  // 值为校验过的布尔字面量，解析见 features/credits/credits-switch.ts。
  CREDITS_ENABLED: optional,
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  GITHUB_CLIENT_ID: optional,
  GITHUB_CLIENT_SECRET: optional,
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  // Billing — provider roster + per-vendor secrets. Blank keys switch a vendor
  // off; see features/billing/providers/catalog.ts for the gate.
  BILLING_PROVIDERS: optional,
  WAFFO_ENV: optional,
  CREEM_ENV: optional,
  PAYPAL_ENV: optional,
  DODO_ENV: optional,
  WAFFO_MERCHANT_ID: optional,
  WAFFO_PRIVATE_KEY: optional,
  WAFFO_PRIVATE_KEY_BASE64: optional,
  WAFFO_WEBHOOK_PUBLIC_KEY: optional,
  CREEM_API_KEY: optional,
  CREEM_WEBHOOK_SECRET: optional,
  PAYPAL_CLIENT_ID: optional,
  PAYPAL_CLIENT_SECRET: optional,
  PAYPAL_WEBHOOK_ID: optional,
  DODO_PAYMENTS_API_KEY: optional,
  DODO_PAYMENTS_WEBHOOK_KEY: optional,
  ADMIN_EMAILS: optional,
  TURNSTILE_SITE_KEY: optional,
  TURNSTILE_SECRET_KEY: optional,
  SENTRY_DSN: optional,
  // Rust core (features/rust). Off unless RUST_CORE_ENABLED is truthy; the
  // rules below then demand an address and a usable secret.
  RUST_CORE_ENABLED: optional,
  RUST_CORE_BASE_URL: optional,
  RUST_CORE_HMAC_SECRET: optional,
  RUST_CORE_TIMEOUT_MS: optional,
  RUST_CORE_TRANSPORT: optional,
  RUST_CORE_ACCESS_CLIENT_ID: optional,
  RUST_CORE_ACCESS_CLIENT_SECRET: optional,
})

/** Every env key this app reads. Single source for the template parity gate. */
export const ENV_KEYS = Object.keys(envObject.shape) as readonly (keyof z.infer<typeof envObject>)[]

const envSchema = envObject.superRefine((env, ctx) => {
  // OAuth: half a pair is always a misconfiguration.
  const pair = (a: keyof typeof env, b: keyof typeof env, label: string) => {
    if (!!env[a] !== !!env[b]) {
      ctx.addIssue({ code: 'custom', path: [a], message: `${label}: set both ${a} and ${b}, or neither` })
    }
  }
  pair('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'Google OAuth')
  pair('GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GitHub OAuth')
  pair('TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'Turnstile')

  // Billing providers: only judged when the operator actually listed them.
  //
  // Gating on BILLING_PROVIDERS is what keeps this from breaking a deploy.
  // An unset switch means "all four, each still secret-gated", so judging
  // every vendor unconditionally would hard-crash boot for someone who set
  // CREEM_API_KEY months ago and never turned Creem on — the opposite of the
  // repo's graceful-degradation rule.
  const enabled = (env.BILLING_PROVIDERS ?? '').split(',').map((x) => x.trim()).filter(Boolean)

  // A misspelled vendor id is worse than a missing one: it is silently not in
  // the roster, so its button never appears and nothing anywhere says why.
  // An unset switch is legitimate ("all vendors, each still secret-gated"),
  // but a *listed* token has to name a vendor we actually ship.
  const unknownProviders = enabled.filter(
    (id) => !(KNOWN_BILLING_PROVIDERS as readonly string[]).includes(id),
  )
  if (unknownProviders.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['BILLING_PROVIDERS'],
      message:
        `BILLING_PROVIDERS has unknown vendor(s): ${unknownProviders.join(', ')} — ` +
        `expected a comma-separated subset of ${KNOWN_BILLING_PROVIDERS.join(', ')}`,
    })
  }

  // Non-secretable mode switches. Blank means sandbox/test (the safe default),
  // and the exact spelling genuinely differs per vendor — WAFFO_ENV wants
  // `prod`, the other three only treat the word `live` as production. A typo
  // therefore fails silently in the one direction nobody wants: a live
  // deployment that stays in test mode and never charges anyone.
  const providerMode = (key: keyof typeof env, allowed: readonly string[]) => {
    const value = env[key]?.trim()
    if (!value || allowed.includes(value)) return
    ctx.addIssue({
      code: 'custom',
      path: [key],
      message: `${key} must be ${allowed.join(' or ')} (got "${value}"); leave it blank for sandbox/test`,
    })
  }
  providerMode('WAFFO_ENV', ['test', 'prod'])
  providerMode('CREEM_ENV', ['test', 'live'])
  providerMode('PAYPAL_ENV', ['sandbox', 'live'])
  providerMode('DODO_ENV', ['test', 'live'])

  // A timeout of "10s" or "-1" reads as *no* timeout in the client's parser
  // (`Number(raw)` → NaN / out of range → default), which turns a configured
  // budget into a silent fallback. Judges the same shape `timeoutOf()` accepts.
  const rawTimeout = env.RUST_CORE_TIMEOUT_MS?.trim()
  if (rawTimeout) {
    const parsed = Number(rawTimeout)
    if (!Number.isInteger(parsed) || parsed < 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['RUST_CORE_TIMEOUT_MS'],
        message: `RUST_CORE_TIMEOUT_MS must be a positive integer of at least 100 (got "${rawTimeout}")`,
      })
    }
  }
  if (enabled.includes('waffo')) {
    // Waffo accepts the private key in two shapes; having both is fine, but
    // its merchant id / webhook key / private key are all-or-nothing.
    pair('WAFFO_MERCHANT_ID', 'WAFFO_WEBHOOK_PUBLIC_KEY', 'Waffo Pancake')
  }
  if (enabled.includes('creem')) pair('CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'Creem')
  if (enabled.includes('paypal')) pair('PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PayPal')
  if (enabled.includes('dodo')) pair('DODO_PAYMENTS_API_KEY', 'DODO_PAYMENTS_WEBHOOK_KEY', 'Dodo Payments')

  // A Stripe secret key with no webhook secret means webhooks fail signature
  // verification silently.
  if (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['STRIPE_WEBHOOK_SECRET'],
      message: 'STRIPE_WEBHOOK_SECRET is required when STRIPE_SECRET_KEY is set',
    })
  }

  // A mode switch is a boolean in string clothing, and a typo ("flase") must not
  // read as the default "on" — that would flip a security control silently.
  if (env.AUTH_EMAIL_VERIFY && parseBoolSwitch(env.AUTH_EMAIL_VERIFY) === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_EMAIL_VERIFY'],
      message: `AUTH_EMAIL_VERIFY must be true or false (got "${env.AUTH_EMAIL_VERIFY}")`,
    })
  }

  // Same rule for the credits master switch: "flase" silently reading as the
  // default would leave the operator staring at a credits UI they believed
  // they had hidden (or vice versa).
  if (env.CREDITS_ENABLED && parseBoolSwitch(env.CREDITS_ENABLED) === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['CREDITS_ENABLED'],
      message: `CREDITS_ENABLED must be true or false (got "${env.CREDITS_ENABLED}")`,
    })
  }

  // Rust core: switched on means it has to be reachable and signable. Left
  // unchecked, `RUST_CORE_ENABLED=true` with no secret would boot fine and then
  // 500 the admin page on every visit, which reads as "the core is down".
  if (parseBoolSwitch(env.RUST_CORE_ENABLED) === true) {
    const baseUrl = env.RUST_CORE_BASE_URL?.trim() ?? ''
    if (!baseUrl) {
      ctx.addIssue({
        code: 'custom',
        path: ['RUST_CORE_BASE_URL'],
        message: 'RUST_CORE_BASE_URL is required when RUST_CORE_ENABLED is true',
      })
    } else if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
      ctx.addIssue({
        code: 'custom',
        path: ['RUST_CORE_BASE_URL'],
        message: `RUST_CORE_BASE_URL must be an absolute http(s) URL (got "${baseUrl}")`,
      })
    }
    const secret = env.RUST_CORE_HMAC_SECRET ?? ''
    if (secret.trim().length < 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['RUST_CORE_HMAC_SECRET'],
        message:
          'RUST_CORE_HMAC_SECRET must be at least 32 characters when RUST_CORE_ENABLED is true ' +
          '(generate one with `flarestarter-core gen-secret`)',
      })
    }
    // A typo here would land on `auto`, which looks identical on a host that
    // *has* the binding — until it does not, and traffic quietly takes the
    // public path. Judges the same values `transport.ts` accepts.
    const transport = env.RUST_CORE_TRANSPORT?.trim().toLowerCase() ?? ''
    if (transport && transport !== 'auto' && transport !== 'binding' && transport !== 'http') {
      ctx.addIssue({
        code: 'custom',
        path: ['RUST_CORE_TRANSPORT'],
        message: `RUST_CORE_TRANSPORT must be auto, binding or http (got "${env.RUST_CORE_TRANSPORT}")`,
      })
    }
    // Access service tokens are all-or-nothing, like every other credential
    // pair here: half of one sends a single header and gets a 302 to a login
    // page, which surfaces as "the core is unreachable" and hides the cause.
    const accessId = env.RUST_CORE_ACCESS_CLIENT_ID?.trim() ?? ''
    const accessSecret = env.RUST_CORE_ACCESS_CLIENT_SECRET?.trim() ?? ''
    if (!!accessId !== !!accessSecret) {
      ctx.addIssue({
        code: 'custom',
        path: [accessId ? 'RUST_CORE_ACCESS_CLIENT_SECRET' : 'RUST_CORE_ACCESS_CLIENT_ID'],
        message:
          'Access service tokens: set both RUST_CORE_ACCESS_CLIENT_ID and ' +
          'RUST_CORE_ACCESS_CLIENT_SECRET, or neither',
      })
    }
  } else if (env.RUST_CORE_ENABLED && parseBoolSwitch(env.RUST_CORE_ENABLED) === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['RUST_CORE_ENABLED'],
      message: `RUST_CORE_ENABLED must be true or false (got "${env.RUST_CORE_ENABLED}")`,
    })
  }
})

/** Fully-validated env. Required fields are non-optional here. */
export type Env = z.infer<typeof envObject>

export interface EnvReport {
  errors: string[]
  warnings: string[]
}

/**
 * Validate raw env. Returns hard `errors` (block startup) and soft `warnings`.
 *
 * `extra.configuredProviders` is the list of vendors that have at least one
 * product id in plans.config.ts. It is injected rather than imported so this stays a
 * pure function (node-tested, no cloudflare:workers in its module graph); see
 * `assertEnvOnce` for the caller that supplies it.
 */
export function validateEnv(
  raw: Record<string, string | undefined>,
  extra: { configuredProviders?: readonly string[] } = {},
): EnvReport {
  const result = envSchema.safeParse(raw)
  const errors = result.success
    ? []
    : result.error.issues.map((i) => i.message)

  // Soft advice — never blocks startup.
  const warnings: string[] = []
  const has = (k: string) => typeof raw[k] === 'string' && raw[k]!.trim() !== ''

  // (No "no product ids" warning: product ids moved into plans.config.ts, a TS module
  // this pure validator deliberately does not import. The registry reports an
  // unconfigured tier on the checkout page instead, where the operator sees it.)

  // Asked for email verification but no way to deliver the mail: the switch is
  // then inert and sign-ups go straight through (features/auth/email-verification.ts).
  // That is a security decision nobody made on purpose — say so at boot.
  //
  // "No way to deliver" means key **or** sender missing: `hasEmailDelivery` is
  // the same predicate the enforcement switch uses, so this warning cannot drift
  // from the behaviour it describes (a key without EMAIL_FROM is not sendable).
  const emailKey = emailApiKey(raw)
  if (parseBoolSwitch(raw.AUTH_EMAIL_VERIFY) === true && !hasEmailDelivery(raw)) {
    warnings.push(
      `AUTH_EMAIL_VERIFY is on but email delivery is not configured (need ${EMAIL_API_KEY_VAR} ` +
        'and a valid EMAIL_FROM) — email verification will stay OFF and verification emails ' +
        'cannot be delivered. Set both, or set AUTH_EMAIL_VERIFY=false if you meant to skip verification.',
    )
  }

  // Flowmails has no shared test sender: `from` must be a bare address on the
  // domain the key is bound to (the backend answers 422 `from_domain_mismatch`
  // otherwise), so an unset/garbled EMAIL_FROM leaves us nothing to send with.
  if (emailKey && !parseFromHeader(raw.EMAIL_FROM)) {
    warnings.push(
      `${EMAIL_API_KEY_VAR} is set but EMAIL_FROM is unset or not an address — Flowmails requires ` +
        'a from address on the domain your API key is bound to (e.g. "Support <hi@yourdomain.com>"), ' +
        'so emails degrade to the console capture transport.',
    )
  }

  // A provider the operator explicitly listed, whose secrets are missing, hides
  // itself from the checkout page silently — worth hearing at boot rather than
  // from the first customer who tries to pay.
  //
  // Only *explicitly* listed ids are audited. An unset BILLING_PROVIDERS means
  // "all vendors, each still secret-gated", so warning about every vendor that
  // happens to be unconfigured would fire on every fresh install and train
  // operators to ignore the output.
  const explicitlyEnabled = (raw.BILLING_PROVIDERS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  // Plans.ts is a TS module this pure validator deliberately does not import,
  // so the caller passes the configured vendor ids in. See `assertEnvOnce`.
  const configured = extra.configuredProviders ?? []
  for (const id of explicitlyEnabled) {
    const missing = REQUIRED_SECRETS[id]?.filter((k) => !has(k)) ?? []
    if (id === 'waffo' && !has('WAFFO_PRIVATE_KEY') && !has('WAFFO_PRIVATE_KEY_BASE64')) {
      missing.push('WAFFO_PRIVATE_KEY (or WAFFO_PRIVATE_KEY_BASE64)')
    }
    if (missing.length > 0) {
      warnings.push(`BILLING_PROVIDERS lists "${id}" but these are not set: ${missing.join(', ')} — it will not appear at checkout`)
      continue
    }
    // Secrets are in place but no product ids are. Nothing fails: webhooks
    // verify, the pricing page renders — and then a paying customer is charged
    // and silently granted nothing, because their price id cannot be resolved
    // back to a tier. This is the one misconfiguration worth shouting about.
    if (configured && !configured.includes(id)) {
      warnings.push(`Billing provider "${id}" is fully configured but plans.config.ts has no product ids for it — checkout will be unavailable and any sale would grant no entitlement. Fill productIds in src/features/billing/plans.config.ts.`)
    }
  }

  return { errors, warnings }
}

/** Secret set each vendor needs before it can be used at all. */
const REQUIRED_SECRETS: Record<string, string[]> = {
  stripe: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'],
  // Waffo's private key has two accepted encodings, so either satisfies it.
  waffo: ['WAFFO_MERCHANT_ID', 'WAFFO_WEBHOOK_PUBLIC_KEY'],
  creem: ['CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET'],
  paypal: ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID'],
  // The webhook key is required too: without it every delivery fails
  // verification, so a completed checkouts would never grant anything.
  dodo: ['DODO_PAYMENTS_API_KEY', 'DODO_PAYMENTS_WEBHOOK_KEY'],
}

let checked = false

/**
 * Validate the live env once per isolate. Warns on soft issues, throws on hard ones.
 *
 * `extra.configuredProviders` comes from the caller (`src/worker.ts` passes
 * `configuredProviders()` from `features/billing/plans`). It is a parameter
 * rather than an import so this module never depends on `src/features/**`:
 * `lib` is the base layer, and the billing module graph would drag the whole
 * vendor SDK surface into a function that only needs five strings.
 */
export async function assertEnvOnce(
  extra: { configuredProviders?: readonly string[] } = {},
): Promise<void> {
  if (checked) return
  const { env } = await import('./env')
  const raw = env as unknown as Record<string, string | undefined>
  const { errors, warnings } = validateEnv(raw, extra)
  // Boot warnings are structured lines too: an operator greps/filters Workers
  // Logs by `scope=boot`, and a warning that only exists as prose is a warning
  // nobody can alert on.
  const bootLog = createLogger('boot')
  for (const warning of warnings) bootLog.warn('env warning', { warning })
  // Deployed build (production) without a mail provider key: email verification is
  // turned off (auth.server.ts `requireEmailVerification`) and password-reset links
  // can't be delivered — an account-ownership gap. We degrade per the "missing
  // key → feature off" convention, but never silently on a real deployment.
  // `import.meta.env.PROD` is true for any built worker, false under `pnpm dev`.
  if (import.meta.env.PROD && !hasEmailDelivery(raw)) {
    bootLog.warn(
      `${EMAIL_API_KEY_VAR} is not set in a deployed build — email verification is OFF ` +
        'and password-reset emails cannot be delivered. ' +
        `Set ${EMAIL_API_KEY_VAR} (+ EMAIL_FROM) for any real production deployment.`,
      { key: EMAIL_API_KEY_VAR },
    )
  }
  if (errors.length) {
    throw new Error(`Invalid environment configuration:\n${errors.map((e) => `  - ${e}`).join('\n')}`)
  }
  // Memoize only after success — a misconfigured isolate must fail on EVERY request, not just the first.
  checked = true
}
