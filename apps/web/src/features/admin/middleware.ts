import { createServerFn } from '@tanstack/react-start'
import { env } from '@/lib/env'
import { createDb } from '@/db/client'
import { assertAdmin } from './assert-admin.server'
import { clampPage, clampPageSize, clampSortDir } from './params'
import { getAdminStats } from './admin.server'
import type { AdminStats } from './admin.server'
import { getAdminUsers, type AdminUsersParams, type AdminUserRow } from './getAdminUsers'

export type { AdminStats }
export type { AdminUserRow }

/** 仅管理员可过；非管理员 → 404（不泄露 admin 存在）。返回 admin user。 */
export const requireAdmin = createServerFn({ method: 'GET' }).handler(() => assertAdmin())

/** server fn：assertAdmin → 聚合。 */
export const getAdminStatsFn = createServerFn({ method: 'GET' }).handler(async (): Promise<AdminStats> => {
  await assertAdmin()
  return getAdminStats(createDb(env.DB), Date.now())
})

/** server fn: assertAdmin → list users (email/name search) with merged billing. */
export const getAdminUsersFn = createServerFn({ method: 'GET' })
  .validator((d: Partial<AdminUsersParams>) => ({
    q: typeof d?.q === 'string' ? d.q.slice(0, 200) : undefined,
    page: clampPage(d?.page),
    pageSize: clampPageSize(d?.pageSize),
    sortBy: typeof d?.sortBy === 'string' ? d.sortBy : 'createdAt', // getAdminUsers 内部再按白名单回退
    sortDir: clampSortDir(d?.sortDir),
  }))
  .handler(async ({ data }): Promise<{ rows: AdminUserRow[]; total: number }> => {
    await assertAdmin()
    return getAdminUsers(createDb(env.DB), env.STRIPE_SECRET_KEY, data)
  })
