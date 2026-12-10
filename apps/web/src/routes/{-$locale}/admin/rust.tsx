import { createFileRoute, notFound } from '@tanstack/react-router'
import { authClient } from '@/features/auth/auth.client'
import { AppShell } from '@/components/app/app-shell'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { useTranslation } from '@/features/i18n/provider'
import { fmtDateTime } from '@/lib/format-date'
import { getRustCoreStatusFn } from '@/features/rust/status'

export const Route = createFileRoute('/{-$locale}/admin/rust')({
  // Rust copy has its own slice; `admin` is inherited from the admin layout.
  staticData: { copy: ['rust'] },
  loader: async ({ context }) => {
    // Switched off → no page, no nav entry, no URL. A 404 (not a redirect) so a
    // disabled feature leaves no trace, same rule as the credits screens. The
    // flag is admin-only and arrives with the admin layout's context, so this
    // costs no extra RPC; `getRustCoreStatusFn()` re-checks it server-side.
    if (!context.adminFlags.rustEnabled) throw notFound()
    return getRustCoreStatusFn()
  },
  component: RustCoreAdmin,
})

function RustCoreAdmin() {
  const status = Route.useLoaderData()
  const { data: session } = authClient.useSession()
  const { t } = useTranslation()

  return (
    <AppShell
      user={{
        name: session?.user?.name,
        email: session?.user?.email ?? '',
        role: session?.user?.role ?? 'admin',
        image: session?.user?.image ?? null,
      }}
      isPro={false}
      active="admin-rust"
      crumb={t('chrome.navAdmin')}
    >
      <div className="mb-6">
        <h1 className="page-h">{t('rust.title')}</h1>
        <p className="mt-1.5 text-[14.5px] text-fg-2">{t('rust.sub')}</p>
      </div>

      {!status.ok ? (
        <Card className="p-5">
          <div className="flex items-center gap-2">
            <Badge variant="warn" dot>
              {t('rust.unreachableTitle')}
            </Badge>
            <code className="font-mono text-xs text-fg-2">{status.code}</code>
          </div>
          <p className="mt-2 text-[14px] text-fg-2">{t('rust.unreachableBody')}</p>
          <pre className="mt-3 overflow-x-auto rounded-md bg-inset p-3 font-mono text-[12.5px] text-fg-2">
            {status.message}
          </pre>
        </Card>
      ) : (
        <div className="grid gap-4">
          <Card className="p-5">
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Fact label={t('rust.version')} value={status.health.version} />
              <Fact
                label={t('rust.uptime')}
                value={t('rust.uptimeSeconds', {
                  n: String(Math.floor(status.health.uptime_seconds)),
                })}
              />
              <Fact label={t('rust.database')} value={status.health.database} />
              <Fact
                label={t('rust.objectStore')}
                value={status.health.object_store ? t('rust.enabled') : t('rust.disabled')}
              />
            </dl>
          </Card>

          <Card className="p-5">
            <h2 className="text-sm font-semibold">{t('rust.queue')}</h2>
            <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Fact label={t('rust.pending')} value={String(status.stats.pending)} />
              <Fact label={t('rust.sending')} value={String(status.stats.sending)} />
              <Fact label={t('rust.succeeded')} value={String(status.stats.succeeded)} />
              <Fact label={t('rust.failed')} value={String(status.stats.failed)} />
            </dl>
          </Card>

          <Card className="overflow-x-auto">
            <h2 className="px-4 pt-4 text-sm font-semibold">{t('rust.recentJobs')}</h2>
            <table className="mt-3 w-full text-sm">
              <thead>
                <tr className="text-left text-fg-3">
                  <th className="px-4 py-2">{t('rust.kind')}</th>
                  <th className="px-4 py-2">{t('rust.status')}</th>
                  <th className="px-4 py-2">{t('rust.attempts')}</th>
                  <th className="px-4 py-2">{t('rust.created')}</th>
                  <th className="px-4 py-2">{t('rust.jobId')}</th>
                </tr>
              </thead>
              <tbody>
                {status.jobs.map((job) => (
                  <tr key={job.id} className="border-t border-border">
                    <td className="px-4 py-2">{job.kind}</td>
                    <td className="px-4 py-2">
                      <Badge variant={job.status === 'failed' ? 'warn' : job.status === 'succeeded' ? 'ok' : 'free'}>
                        {job.status}
                      </Badge>
                    </td>
                    <td className="px-4 py-2">
                      {job.attempts}/{job.max_attempts}
                    </td>
                    <td className="px-4 py-2">{fmtDateTime(job.created_at)}</td>
                    <td className="px-4 py-2 font-mono text-xs text-fg-2">{job.id}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {status.jobs.length === 0 && (
              <p className="p-4 text-sm text-fg-3">{t('rust.jobsEmpty')}</p>
            )}
          </Card>
        </div>
      )}
    </AppShell>
  )
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[12.5px] text-fg-3">{label}</dt>
      <dd className="mt-0.5 font-mono text-[14px]">{value}</dd>
    </div>
  )
}
