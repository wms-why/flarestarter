/**
 * Shared gate: authenticated admin or 404 (non-admins must not learn the admin
 * surface exists).
 *
 * This module is only the wiring — `env`, the request cookie and a better-auth
 * instance. The decision itself (fresh session, `ADMIN_EMAILS` sync, demotion
 * invalidation) lives in `assert-admin.core.ts`, which a workers test can import
 * without dragging `@tanstack/react-start/server` into the pool.
 *
 * Lives in a `.server.ts` module so both the admin server fns (`middleware.ts`,
 * via `src/server/middleware.ts`) and raw server routes (`/api/auth/$`) share the
 * exact same gate — a weaker inline check on any admin surface reopens the
 * revocation bypass.
 */
import { getRequestHeader } from '@tanstack/react-start/server'
import { env } from '@/lib/env'
import { createDb } from '@/db/client'
import { createAuth, type AuthEnv } from '@/features/auth/auth.server'
import type { SessionUser } from '@/features/auth/readUser.server'
import { assertAdminWith } from './assert-admin.core'

export interface AdminGateOptions {
  /**
   * Request headers to authenticate with. Defaults to the current request's
   * cookie. Raw routes pass `request.headers`; workers tests pass a session
   * cookie they created in-process.
   */
  headers?: Headers
  /**
   * Override the auth env. Production always uses the Worker env; a workers test
   * injects a deterministic secret/URL (and a different `ADMIN_EMAILS`) so it can
   * exercise promotion and revocation without mutating bindings.
   */
  authEnv?: AuthEnv
}

/** Throws `notFound()` unless the caller is an admin in ADMIN_EMAILS. */
export async function assertAdmin(opts: AdminGateOptions = {}): Promise<SessionUser> {
  const authEnv = opts.authEnv ?? (env as unknown as AuthEnv)
  const headers = opts.headers ?? new Headers({ cookie: getRequestHeader('cookie') ?? '' })
  const db = createDb(env.DB)
  return assertAdminWith({
    auth: createAuth(authEnv, db),
    db,
    headers,
    adminEmails: authEnv.ADMIN_EMAILS,
  })
}
