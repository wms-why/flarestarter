/**
 * Test helpers for auth integration tests.
 *
 * Schema is NOT here: every workers test bootstraps from the real migrations
 * with `applyMigrations(env.DB)` (`src/db/test-db.ts`). Hand-written DDL drifted,
 * so `src/architecture.node.test.ts` forbids it.
 *
 * Provides `createTestAuth` — a betterAuth instance that captures sent emails
 * (no real SMTP) — plus cookie/token helpers.
 */
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { admin } from 'better-auth/plugins'
import type { DB } from '@/db/client'
import { isAdminEmail } from '@/features/admin/is-admin'
import * as schema from './auth.schema'

// ---------------------------------------------------------------------------
// Auth env for tests — secret/URL are arbitrary but required by better-auth
// ---------------------------------------------------------------------------
const TEST_AUTH_ENV = {
  BETTER_AUTH_SECRET: 'test-secret-for-vitest-only-32-chars!!',
  BETTER_AUTH_URL: 'http://localhost',
}

/** Captured email shape. */
interface CapturedEmail {
  to: string
  url: string
}

// ---------------------------------------------------------------------------
// createTestAuth — same config as createAuth but email hooks push to array.
// Pass adminEmails (comma-separated) to wire the bootstrap databaseHook that
// assigns role='admin' on sign-up for matching emails (same logic as production).
// ---------------------------------------------------------------------------
export function createTestAuth(db: DB, adminEmails?: string) {
  const sentEmails: CapturedEmail[] = []

  const auth = betterAuth({
    secret: TEST_AUTH_ENV.BETTER_AUTH_SECRET,
    baseURL: TEST_AUTH_ENV.BETTER_AUTH_URL,
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      sendResetPassword: async ({ user, url }) => {
        sentEmails.push({ to: user.email, url })
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: async ({ user, url }) => {
        sentEmails.push({ to: user.email, url })
      },
    },
    session: { cookieCache: { enabled: true, maxAge: 5 * 60 } },
    user: { deleteUser: { enabled: true } },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              role: isAdminEmail(user.email, adminEmails) ? 'admin' : 'user',
            },
          }),
        },
      },
    },
    plugins: [admin()],
    // No tanstackStartCookies plugin in test — it tries to import @tanstack/react-start-server
  })

  return { auth, sentEmails }
}

// ---------------------------------------------------------------------------
// extractToken — parse token from a better-auth URL.
// Supports two formats:
//   - Query param:  .../verify-email?token=XYZ
//   - Path segment: .../reset-password/XYZ?callbackURL=...
// ---------------------------------------------------------------------------
export function extractToken(url: string): string {
  const u = new URL(url)
  // Try query param first (email verification)
  const queryToken = u.searchParams.get('token')
  if (queryToken) return queryToken
  // Fall back to last path segment (password reset: /reset-password/{token})
  const segments = u.pathname.split('/').filter(Boolean)
  const last = segments[segments.length - 1]
  if (last && last !== 'reset-password') return last
  throw new Error(`No token in URL: ${url}`)
}

// ---------------------------------------------------------------------------
// extractCookie — get the Set-Cookie header value from a Response
// ---------------------------------------------------------------------------
export function extractCookie(response: Response): string {
  // better-auth may set multiple cookies; join them for subsequent requests
  const setCookie = response.headers.get('set-cookie')
  if (!setCookie) throw new Error('No Set-Cookie header on response')
  return setCookie
}
