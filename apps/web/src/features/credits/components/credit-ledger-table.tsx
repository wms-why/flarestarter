import { useTranslation } from '@/features/i18n/provider'
import { formatNumber } from '@/features/i18n/format'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { fmtDate } from '@/lib/format-date'
import { ledgerKindLabel } from '../ledger-label'
import type { CreditLedgerRow } from '../credits.schema'

/**
 * Append-only ledger table: signed delta (green for credits in, red for out),
 * the resulting balance, the reference and the timestamp.
 *
 * The kind label comes from `ledgerKindLabel`, which maps the DB string to an
 * i18n key — the table no longer hardcodes English labels, so the zh page
 * shows 月度发放 / 消费 / 退款 instead of `grant.monthly` / `consume`.
 *
 * `emptyLabel` lets a host page say what "no rows" means in its own context
 * (the credits page shows the full history, the account page a 5-row preview).
 */
export function CreditLedgerTable({
  rows,
  emptyLabel,
}: {
  rows: CreditLedgerRow[]
  emptyLabel?: string
}) {
  const { t, locale } = useTranslation()
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('credits.kind')}</TableHead>
          <TableHead>{t('credits.delta')}</TableHead>
          <TableHead>{t('credits.after')}</TableHead>
          <TableHead>{t('credits.ref')}</TableHead>
          <TableHead>{t('credits.period')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={5} className="p-6 text-center text-sm text-fg-3">
              {emptyLabel ?? t('credits.noHistory')}
            </TableCell>
          </TableRow>
        ) : (
          rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <Badge variant={row.delta >= 0 ? 'ok' : 'warn'}>
                  {ledgerKindLabel(row.kind, t)}
                </Badge>
              </TableCell>
              <TableCell>
                <span
                  className="font-mono font-semibold tabular-nums"
                  style={{ color: row.delta >= 0 ? 'var(--success)' : 'var(--destructive)' }}
                >
                  {row.delta >= 0 ? `+${row.delta}` : row.delta}
                </span>
              </TableCell>
              <TableCell className="font-mono tabular-nums">{formatNumber(row.balanceAfter, locale)}</TableCell>
              <TableCell className="font-mono text-[12.5px] text-fg-3">{row.ref ?? '—'}</TableCell>
              <TableCell className="font-mono text-[12.5px] text-fg-3">{fmtDate(row.createdAt)}</TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  )
}
