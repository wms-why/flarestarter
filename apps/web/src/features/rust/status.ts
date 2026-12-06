/**
 * Server fns for the Rust core, and the two gates they enforce.
 *
 * The order is deliberate and is the same everywhere in this repo:
 * `assertAdmin` first (a non-admin must get a 404 and learn nothing), then
 * `assertRustEnabled` (a switched-off core is refused before a single byte is
 * signed or sent). Doing the switch check first would tell a would-be attacker
 * that this deployment *has* a core; doing it not at all would let a forged
 * request reach a tunnel the operator removed.
 *
 * `rustCoreEnabled` exists because route loaders cannot read `@/lib/env`
 * themselves — route modules are bundled for the client too — so the switch
 * travels over the server-fn boundary, exactly like `creditsFeatureEnabled`.
 */
import { createServerFn } from '@tanstack/react-start'
import type { RustCoreErrorCode } from './errors'
import type { RustHealth, RustJob, RustQueueStats } from './api'

/** Whether this deployment talks to a Rust core (`RUST_CORE_ENABLED`). */
export const rustCoreEnabled = createServerFn({ method: 'GET' }).handler(
  async (): Promise<boolean> => {
    const { env } = await import('@/lib/env')
    const { isRustEnabled } = await import('./rust-switch')
    return isRustEnabled(env)
  },
)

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

export const getRustCoreStatusFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<RustCoreStatus> => {
    const { assertAdmin } = await import('@/features/admin/assert-admin.server')
    await assertAdmin()

    const { env } = await import('@/lib/env')
    const { assertRustEnabled } = await import('./rust-switch')
    assertRustEnabled(env)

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
  },
)
