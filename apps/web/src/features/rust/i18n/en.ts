import type { Widen } from '@/features/i18n/widen'

/**
 * Rust core admin copy — its own slice, not part of `admin`.
 *
 * `/admin/rust` is the only page that renders these keys, and the admin slice is
 * loaded by `/admin/users` and `/admin` too. Keeping them here means a clone that
 * never installs the core does not ship (or download) strings about tunnels and
 * Turso queues, and the i18n route gate can prove the declaration matches the use.
 */
export const en = {
  rust: {
    title: 'Rust core',
    sub: 'Health, Turso queue depth and the newest jobs from the long-lived Rust process behind the tunnel.',
    version: 'Version',
    uptime: 'Uptime',
    database: 'Database',
    objectStore: 'Object store',
    queue: 'Queue',
    pending: 'Pending',
    sending: 'Sending',
    succeeded: 'Succeeded',
    failed: 'Failed',
    recentJobs: 'Newest jobs',
    jobsEmpty: 'No jobs yet.',
    jobId: 'Job',
    kind: 'Kind',
    status: 'Status',
    attempts: 'Attempts',
    created: 'Created',
    enabled: 'Enabled',
    disabled: 'Disabled',
    uptimeSeconds: '{n}s',
    unreachableTitle: 'Cannot reach the Rust core',
    unreachableBody:
      'The tunnel, the process or the shared secret is not right. The classified reason is below — see /docs/platform/rust-core.',
  },
} as const

export type Dict = Widen<typeof en>
