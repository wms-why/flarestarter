import { createFileRoute } from '@tanstack/react-router'
import { env } from '@/lib/env'
import { createDb } from '@/db/client'
import { createAuth } from '@/features/auth/auth.server'
import { assertAdmin } from '@/features/admin/assert-admin.server'
import { guardAdminApi } from '@/features/admin/api-auth-guard'

const handler = async ({ request }: { request: Request }) => {
  // better-auth's admin plugin (`/api/auth/admin/*`) authorises on the session's
  // `role`, which the cookie cache keeps for five minutes. Our own gate is
  // ADMIN_EMAILS, so a demoted admin would keep working here after every page of
  // ours started 404ing. Run the same gate first — it also performs the demotion
  // invalidation — and refuse with a 404 (not a 403: the endpoint must not
  // advertise itself).
  const blocked = await guardAdminApi(request, () => assertAdmin({ headers: request.headers }))
  if (blocked) return blocked

  const auth = createAuth(env, createDb(env.DB))
  return auth.handler(request)
}

export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      GET: handler,
      POST: handler,
    },
  },
})
