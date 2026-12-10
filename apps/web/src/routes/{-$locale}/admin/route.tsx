import { createFileRoute, Outlet } from '@tanstack/react-router'
import { getAdminContext } from '@/features/admin/middleware'

/**
 * The admin gate, and it is a `beforeLoad` — not a loader.
 *
 * TanStack Router runs every matching `beforeLoad` (parent first) before it runs
 * any loader, so the gate is guaranteed to complete before a child loader can
 * fire. As a loader this was only a convention: `/admin/rust` could start its
 * own `getRustCoreStatusFn()` call while `requireAdmin()` was still checking the
 * session, which meant an unauthorised visitor could make the server do work
 * (and touch the tunnel) before being refused.
 *
 * `getAdminContext()` returns `{ adminUser, adminFlags, publicFlags }`:
 *   - `adminUser` is the identity the children render with,
 *   - `adminFlags.rustEnabled` lets `/admin/rust` 404 without another RPC,
 *   - `publicFlags.creditsEnabled` does the same for `/admin/credits`.
 *
 * Both flag sets are only reachable through `adminMiddleware`, which is why the
 * admin-only one may exist here at all.
 */
export const Route = createFileRoute('/{-$locale}/admin')({
  // `credits` is declared by the pages that actually render `credits.*` copy
  // (/admin and /admin/credits); keeping it here would ship it to /admin/users.
  staticData: { copy: ['admin', 'billing'] },
  beforeLoad: () => getAdminContext(),
  head: () => ({ meta: [{ name: 'robots', content: 'noindex' }] }),
  component: () => <Outlet />,
})
