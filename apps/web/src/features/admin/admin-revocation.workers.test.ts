/**
 * Admin **revocation** — the part of the admin gate that is easy to get wrong and
 * invisible in a UI test.
 *
 * `ADMIN_EMAILS` is the source of truth, but two caches sit in front of it:
 * better-auth's session cookie cache (5 minutes, carries `role`) and better-auth's
 * own `/api/auth/admin/*` endpoints (they check the session role, not our env). A
 * demoted admin therefore keeps working everywhere until the cache expires — the
 * classic "I removed them from the env but they still banned a user" bug.
 *
 * These tests pin the fix:
 *   1. `assertAdminWith` demotes the DB row, refreshes the session past the cookie
 *      cache, and refuses the request.
 *   2. `/api/auth/admin/*` goes through `guardAdminApi`, which applies the same
 *      gate (404), while `stop-impersonating` stays reachable.
 *
 * The gate is exercised through its pure core (`assert-admin.core.ts`) because
 * `assert-admin.server.ts` carries `@tanstack/react-start/server`, which does not
 * resolve in the workers pool.
 */
import { describe, expect, test, beforeAll } from 'vitest'
import { env } from 'cloudflare:test'
import { eq } from 'drizzle-orm'
import { applyMigrations } from '@/db/test-db'
import { createDb } from '@/db/client'
import { user as userTable } from '@/features/auth/auth.schema'
import { createTestAuth, extractCookie, extractToken } from '@/features/auth/test-helpers'
import { assertAdminWith, type Auth } from './assert-admin.core'
import { guardAdminApi, isAdminApiExitPath, isAdminApiPath } from './api-auth-guard'

const PASSWORD = 'Password123!'

beforeAll(async () => {
  await applyMigrations(env.DB)
})

/** Join every `Set-Cookie` into a `Cookie` header value (attributes stripped). */
function cookieHeader(response: Response): string {
  const withGetSetCookie = response.headers as unknown as { getSetCookie?: () => string[] }
  const all =
    typeof withGetSetCookie.getSetCookie === 'function'
      ? withGetSetCookie.getSetCookie()
      : [extractCookie(response)]
  return all
    .map((raw) => raw.split(';')[0].trim())
    .filter((pair) => pair.includes('=') && pair.split('=')[1]?.trim())
    .join('; ')
}

interface SignedIn {
  auth: Auth
  headers: Headers
  email: string
}

/**
 * Merge `Set-Cookie` values from a response into an existing `Cookie` header.
 *
 * This is what a browser does between requests, and it is the only way to prove
 * the demotion 404 actually *hands back* a cookie that clears `role=admin`
 * instead of leaving the stale one in place.
 */
function applySetCookies(cookie: string, setCookies: readonly string[]): string {
  const pairs = new Map<string, string>()
  for (const pair of cookie.split(';')) {
    const trimmed = pair.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) pairs.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  for (const raw of setCookies) {
    const head = raw.split(';')[0]
    const eq = head.indexOf('=')
    if (eq <= 0) continue
    const name = head.slice(0, eq).trim()
    const value = head.slice(eq + 1).trim()
    // An empty value is a deletion (better-auth clears the cache cookie that way).
    if (value) pairs.set(name, value)
    else pairs.delete(name)
  }
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Sign up + verify + sign in a user whose email is in ADMIN_EMAILS. */
async function signedInAdmin(email: string): Promise<SignedIn> {
  const db = createDb(env.DB)
  const { auth, sentEmails } = createTestAuth(db, email)
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: 'Revocable Admin' }, asResponse: true })
  const verification = sentEmails.find((e) => e.to === email)!
  await auth.api.verifyEmail({ query: { token: extractToken(verification.url) }, asResponse: true })
  const signIn = await auth.api.signInEmail({ body: { email, password: PASSWORD }, asResponse: true })
  expect(signIn.status).toBe(200)
  // `createTestAuth` builds a *different* better-auth option object than
  // `createAuth` (no tanstack-start cookies plugin, captured email hooks), so the
  // two instances are structurally compatible but not the same `Auth<Options>`
  // instantiation. The gate only touches `api.getSession`.
  return {
    auth: auth as unknown as Auth,
    headers: new Headers({ cookie: cookieHeader(signIn) }),
    email,
  }
}

/** The gate as production wires it, minus the Worker env. */
function gate(signedIn: SignedIn, adminEmails: string) {
  return () =>
    assertAdminWith({
      auth: signedIn.auth,
      db: createDb(env.DB),
      headers: signedIn.headers,
      adminEmails,
    })
}

async function roleOf(email: string): Promise<string | null | undefined> {
  const rows = await createDb(env.DB).select().from(userTable).where(eq(userTable.email, email))
  return rows[0]?.role
}

describe('assertAdminWith', () => {
  test('accepts an admin, then refuses once ADMIN_EMAILS drops the email and demotes the row', async () => {
    const email = `revoke-admin-${crypto.randomUUID().slice(0, 8)}@test.com`
    const signedIn = await signedInAdmin(email)

    // Still in ADMIN_EMAILS → the gate opens.
    const admin = await assertAdminWith({
      auth: signedIn.auth,
      db: createDb(env.DB),
      headers: signedIn.headers,
      adminEmails: email,
    })
    expect(admin.email).toBe(email)
    expect(admin.role).toBe('admin')

    // The operator removes the email. The cookie still says role=admin.
    await expect(gate(signedIn, 'someone-else@test.com')()).rejects.toMatchObject({ isNotFound: true })

    // …and the row is demoted, so the stale cache cannot keep the door open.
    expect(await roleOf(email)).toBe('user')
  })

  test('the demotion notFound carries the refreshed Set-Cookie headers', async () => {
    const email = `revoke-headers-${crypto.randomUUID().slice(0, 8)}@test.com`
    const signedIn = await signedInAdmin(email)

    const error = await gate(signedIn, '')()
      .then(() => null)
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ isNotFound: true })

    // The gate attaches them to the thrown not-found so a raw route (which builds
    // its own Response) can forward them — see `guardAdminApi`'s 404 helper.
    const headers = (error as { headers?: Headers }).headers
    expect(headers).toBeDefined()
    expect(headers?.getSetCookie().length).toBeGreaterThan(0)
  })

  test('the demotion refreshes the session past the cookie cache', async () => {
    const email = `revoke-cache-${crypto.randomUUID().slice(0, 8)}@test.com`
    const signedIn = await signedInAdmin(email)

    // A cookie-cache read (the default) says admin before the demotion…
    const cachedBefore = await signedIn.auth.api.getSession({ headers: signedIn.headers })
    expect(cachedBefore?.user.role).toBe('admin')

    await expect(gate(signedIn, '')()).rejects.toMatchObject({ isNotFound: true })
    expect(await roleOf(email)).toBe('user')

    // …and the same cookie, read from the DB, no longer reports admin.
    const fresh = await signedIn.auth.api.getSession({
      headers: signedIn.headers,
      query: { disableCookieCache: true },
    })
    expect(fresh?.user.role ?? 'user').not.toBe('admin')
  })

  test('refuses an anonymous caller', async () => {
    const { auth } = createTestAuth(createDb(env.DB), 'admin@test.com')
    await expect(
      assertAdminWith({
        auth: auth as unknown as Auth,
        db: createDb(env.DB),
        headers: new Headers(),
        adminEmails: 'admin@test.com',
      }),
    ).rejects.toMatchObject({ isNotFound: true })
  })

  test('an admin by DB role but no longer in ADMIN_EMAILS is refused (env is the source of truth)', async () => {
    const email = `db-admin-${crypto.randomUUID().slice(0, 8)}@test.com`
    const signedIn = await signedInAdmin(email)
    // Sign-up already stamped role=admin; ADMIN_EMAILS is now empty.
    expect(await roleOf(email)).toBe('admin')
    await expect(gate(signedIn, '')()).rejects.toMatchObject({ isNotFound: true })
    expect(await roleOf(email)).toBe('user')
  })
})

describe('guardAdminApi', () => {
  test('matches only the better-auth admin endpoints', () => {
    expect(isAdminApiPath('/api/auth/admin')).toBe(true)
    expect(isAdminApiPath('/api/auth/admin/list-users')).toBe(true)
    expect(isAdminApiPath('/api/auth/admin/list-users/')).toBe(true)
    expect(isAdminApiPath('/api/auth/sign-in/email')).toBe(false)
    expect(isAdminApiPath('/api/auth/adminx')).toBe(false)
    expect(isAdminApiPath('/api/auth')).toBe(false)
  })

  test('lets non-admin auth paths through untouched', async () => {
    const request = new Request('http://localhost/api/auth/sign-in/email', { method: 'POST' })
    expect(await guardAdminApi(request, () => Promise.reject(new Error('must not be called')))).toBeNull()
  })

  test('a demoted admin gets 404 from /api/auth/admin/* during the cookie-cache window', async () => {
    const email = `revoke-api-${crypto.randomUUID().slice(0, 8)}@test.com`
    const signedIn = await signedInAdmin(email)
    const request = () =>
      new Request('http://localhost/api/auth/admin/list-users', { headers: signedIn.headers })

    // Admin, still in ADMIN_EMAILS → the guard steps aside and better-auth answers.
    expect(await guardAdminApi(request(), gate(signedIn, email))).toBeNull()

    // Removed from ADMIN_EMAILS, cookie still saying role=admin → 404.
    const blocked = await guardAdminApi(request(), gate(signedIn, ''))
    expect(blocked?.status).toBe(404)

    // The DB row is what better-auth reads next, so the bypass window is closed.
    expect(await roleOf(email)).toBe('user')

    // …and the refusal carries the refreshed cookies. The guard builds its own
    // `Response`, so a `Set-Cookie` that only reached the framework response would
    // be dropped here and the browser would keep the cached `role=admin` session.
    const refreshed = blocked?.headers.getSetCookie() ?? []
    expect(refreshed.length, 'the 404 must forward the demotion Set-Cookie').toBeGreaterThan(0)

    // Applied like a browser would: a *cookie-cache* read (no disableCookieCache)
    // no longer reports admin either — the stale cache is gone, not just ignored.
    const mergedHeaders = new Headers({
      cookie: applySetCookies(signedIn.headers.get('cookie') ?? '', refreshed),
    })
    const cachedRead = await signedIn.auth.api.getSession({ headers: mergedHeaders })
    expect(cachedRead?.user.role ?? 'user').not.toBe('admin')
  })

  test('stop-impersonating stays reachable for the impersonated (non-admin) session', async () => {
    const request = new Request('http://localhost/api/auth/admin/stop-impersonating', { method: 'POST' })
    expect(isAdminApiExitPath('/api/auth/admin/stop-impersonating')).toBe(true)
    expect(await guardAdminApi(request, () => Promise.reject(new Error('must not be called')))).toBeNull()
  })
})
