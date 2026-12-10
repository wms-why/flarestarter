/**
 * The Rust core's server fn — and the two gates it declares.
 *
 * The order is deliberate and is the same everywhere in this repo:
 * `adminMiddleware` first (a non-admin must get a 404 and learn nothing), then
 * `requireFeature('rust')` (a switched-off core is refused before a single byte
 * is signed or sent). Doing the switch check first would tell a would-be
 * attacker that this deployment *has* a core; doing it not at all would let a
 * forged request reach a tunnel the operator removed.
 *
 * There is no `rustCoreEnabled` server fn any more. The flag is **admin-only**:
 * a route must never ask "is the core on?" from a public endpoint, because the
 * answer itself describes the deployment. `/admin/rust` reads
 * `adminFlags.rustEnabled` from the admin layout's route context, and this fn's
 * middleware re-checks the same registry (`src/lib/features.ts`) before touching
 * the tunnel.
 */
import { createServerFn } from '@tanstack/react-start'
import { adminMiddleware, requireFeature } from '@/server/middleware'
import type { RustCoreErrorCode } from './errors'
import type { RustHealth, RustJob, RustQueueStats } from './api'

/**
 * What the admin page renders: the core's own health, the Turso queue depth and
 * its newest jobs — or, when the hop fails, the classified reason.
 *
 * A failure is returned, not thrown: "the tunnel is down" is a normal state of
 * an optional service and the page exists to show it, whereas a thrown error
 * would blow up the whole route with a stack trace that says nothing about
 * which of unreachable / unauthorised / misconfigured happened.
 */
export type RustCoreStatus =
  | {
      ok: true
      health: RustHealth
      stats: RustQueueStats
      jobs: RustJob[]
    }
  | { ok: false; code: RustCoreErrorCode; message: string }

export const getRustCoreStatusFn = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware, requireFeature('rust')])
  .handler(async (): Promise<RustCoreStatus> => {
    const { env } = await import('@/lib/env')
    const { RustCoreError } = await import('./errors')
    const { jobStats, listJobs, rustHealth } = await import('./api')
    try {
      const [health, stats, jobs] = await Promise.all([
        rustHealth(env),
        jobStats(env),
        listJobs(env, { limit: 20 }),
      ])
      return { ok: true, health, stats, jobs: jobs.jobs }
    } catch (error) {
      if (error instanceof RustCoreError) {
        return { ok: false, code: error.code, message: error.message }
      }
      return {
        ok: false,
        code: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  })
