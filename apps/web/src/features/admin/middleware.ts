/**
 * Admin server fns: the route gate plus the two list endpoints.
 *
 * Every fn here declares `adminMiddleware` (see `src/server/middleware.ts`) and
 * receives `{ adminUser }` in its context. The gate is *declared*, not repeated
 * as the first line of each handler, so the AST gate in
 * `src/architecture.node.test.ts` can prove that no admin endpoint was added
 * without one — a server fn is a network endpoint and the route loader is not a
 * boundary.
 *
 * `getAdminContext` is what `routes/{-$locale}/admin/route.tsx` awaits in
 * `beforeLoad`: one call returns the admin identity and the flag sets the admin
 * children need (`adminFlags` for `/admin/rust`, `publicFlags` for
 * `/admin/credits`). Returning them from the *gate* means a refused caller never
 * reaches a child loader, and a permitted one does not re-fetch.
 */
import { createServerFn } from '@tanstack/react-start'
import { env } from '@/lib/env'
import { resolveAdminFlags, resolvePublicFlags, type AdminFlags, type PublicFlags } from '@/lib/features'
import { createDb } from '@/db/client'
import type { SessionUser } from '@/features/auth/readUser.server'
import { adminMiddleware } from '@/server/middleware'
import { clampPage, clampPageSize, clampSortDir } from './params'
import { getAdminStats } from './admin.server'
import type { AdminStats } from './admin.server'
import { getAdminUsers, type AdminUsersParams, type AdminUserRow } from './getAdminUsers'

export type { AdminStats }
export type { AdminUserRow }

export interface AdminRouteContext {
  adminUser: SessionUser
  adminFlags: AdminFlags
  publicFlags: PublicFlags
}

/**
 * 仅管理员可过；非管理员 → 404（不泄露 admin 存在）。返回 admin user。
 *
 * `assertAdmin()` runs inside `adminMiddleware` (fresh session + `ADMIN_EMAILS`
 * sync + demotion invalidation), so this is the same gate as the raw routes.
 */
export const requireAdmin = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(({ context }) => context.adminUser)

/**
 * The admin layout's `beforeLoad` payload: identity first (404 for everyone
 * else), then the flag sets. `adminFlags` is only reachable through
 * `adminMiddleware`, which is why it may exist here at all.
 */
export const getAdminContext = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(({ context }): AdminRouteContext => ({
    adminUser: context.adminUser,
    adminFlags: resolveAdminFlags(env),
    publicFlags: resolvePublicFlags(env),
  }))

/** server fn：adminMiddleware → 聚合。 */
export const getAdminStatsFn = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(async (): Promise<AdminStats> => getAdminStats(createDb(env.DB), Date.now()))

/** server fn: adminMiddleware → list users (email/name search) with merged billing. */
export const getAdminUsersFn = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator((d: Partial<AdminUsersParams>) => ({
    q: typeof d?.q === 'string' ? d.q.slice(0, 200) : undefined,
    page: clampPage(d?.page),
    pageSize: clampPageSize(d?.pageSize),
    sortBy: typeof d?.sortBy === 'string' ? d.sortBy : 'createdAt', // getAdminUsers 内部再按白名单回退
    sortDir: clampSortDir(d?.sortDir),
  }))
  .handler(async ({ data }): Promise<{ rows: AdminUserRow[]; total: number }> =>
    getAdminUsers(createDb(env.DB), env.STRIPE_SECRET_KEY, data),
  )
