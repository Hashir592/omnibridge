import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Hourglass, Settings2, TriangleAlert } from 'lucide-react';
import { Fragment, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { amazonHealthApi, type AmazonHealthCard, type AmazonMetric } from '../../auth/api.ts';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SignalLabel, StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { EmptyCell } from '../../kit/table/cells.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDateTime } from '../../lib/format.ts';
import { SellerFeedback } from './feedback.tsx';
import { AccountTitle, BAND, BandLabel, HealthFailed, HealthShell } from './parts.tsx';
import {
  dataAge,
  metricLabel,
  metricValue,
  rangeOf,
  recoveryText,
  thresholdText,
} from './rules.ts';
import { ThresholdsDialog } from './thresholds.tsx';

/** HLT-1, HLT-6: one card per Amazon account. Nothing of eBay is on this page (HLT-3, AT-22). */
export function AmazonHealthPage() {
  const { accounts } = useSearch({ from: '/account-health' });
  const { session } = useAppState();
  const [editing, setEditing] = useState(false);
  return (
    <HealthShell
      filtered={accounts ? '/account-health' : undefined}
      {...(session?.user.isAdmin
        ? {
            actions: (
              <Button
                icon={<Settings2 />}
                onClick={() => {
                  setEditing(true);
                }}
              >
                Edit thresholds
              </Button>
            ),
          }
        : {})}
    >
      <Cards ids={accounts} />
      {editing && (
        <ThresholdsDialog
          onClose={() => {
            setEditing(false);
          }}
        />
      )}
    </HealthShell>
  );
}

// Same attention bands as Home. Missing ratings alone do not indicate a problem.
const needsAttention = (h: AmazonHealthCard) =>
  (h.account_status !== null && h.account_status !== 'normal') ||
  (h.rating !== null && h.rating !== 'good');

function Cards({ ids }: { ids: string | undefined }) {
  const { session, persona, companyId } = useAppState();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ['amazon-health', persona, companyId],
    queryFn: () => amazonHealthApi.health(companyId === 'all' ? undefined : companyId),
    enabled: !!session,
  });
  if (q.isError) return <HealthFailed retry={() => void q.refetch()} />;
  if (!q.data)
    return (
      <Card>
        <LoadingRows rows={6} />
      </Card>
    );
  const selected = ids ? new Set(ids.split(',')) : null;
  const visible = selected ? q.data.filter((h) => selected.has(h.channel_account_id)) : q.data;
  if (selected && visible.length === 0)
    return (
      <Card>
        <p className="px-5 py-8 text-13 text-ink-muted">No accounts match this filter.</p>
      </Card>
    );
  if (q.data.length === 0)
    return (
      <Card>
        <EmptyState
          title={
            companyId === 'all' ? 'No Amazon accounts yet' : 'No Amazon accounts for this company'
          }
          body={
            session?.user.isAdmin
              ? 'Each connected Amazon account gets a card here with its health and seller feedback.'
              : 'Your admin connects Amazon accounts. Each one gets a card here.'
          }
          action={
            session?.user.isAdmin
              ? {
                  label: 'Open Connections',
                  onClick: () => void navigate({ to: '/connections' }),
                }
              : undefined
          }
        />
      </Card>
    );
  const names = new Map(session?.channelAccounts.map((a) => [a.id, a.name]));
  const ordered = [...visible].sort(
    (a, b) =>
      Number(needsAttention(b)) - Number(needsAttention(a)) ||
      (names.get(a.channel_account_id) ?? '').localeCompare(names.get(b.channel_account_id) ?? ''),
  );
  return (
    <div className="flex flex-col gap-5">
      {ordered.map((h) => (
        <HealthCard key={h.channel_account_id} h={h} />
      ))}
    </div>
  );
}

/** HLT-5 beside the title: how old the figures are, and why when the last report failed (HLT-4). */
function Age({ h }: { h: AmazonHealthCard }) {
  if (h.updated_at === null) return null;
  return (
    <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      {h.report_failed_at !== null && (
        <StatusLabel tone="warning">
          Last report could not be read, so these figures are older
        </StatusLabel>
      )}
      <span
        className="num text-xs whitespace-nowrap text-ink-muted"
        title={formatDateTime(h.updated_at)}
      >
        {dataAge(h.updated_at)}
      </span>
    </span>
  );
}

export function HealthCard({ h }: { h: AmazonHealthCard }) {
  return (
    <Card title={<AccountTitle id={h.channel_account_id} />} aside={<Age h={h} />}>
      {h.updated_at === null ? <Waiting failed={h.report_failed_at} /> : <Figures h={h} />}
      <SellerFeedback f={h.feedback} accountId={h.channel_account_id} />
    </Card>
  );
}

function Waiting({ failed }: { failed: string | null }) {
  const Icon = failed === null ? Hourglass : TriangleAlert;
  return (
    <div className="flex items-start gap-3 px-5 py-6">
      <Icon
        aria-hidden
        className={cn('mt-0.5 size-4 shrink-0', failed ? 'text-warning' : 'text-ink-muted')}
      />
      <div>
        <p className="text-13 font-medium">
          {failed === null
            ? 'The first health report is on its way'
            : 'The first health report could not be read'}
        </p>
        <p className="num mt-0.5 text-13 text-ink-muted">
          {failed === null
            ? 'Amazon prepares it after an account is connected. The figures appear here once it is in.'
            : `It arrived on ${formatDateTime(failed)}. The figures appear here once a report can be read.`}
        </p>
      </div>
    </div>
  );
}

function Figures({ h }: { h: AmazonHealthCard }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-divider px-5 py-3.5 text-13">
        {h.account_status !== null && (
          <span className="flex items-center gap-2">
            <span className="text-ink-muted">Account status</span>
            {h.account_status === 'normal' ? (
              <StatusLabel tone="success">Normal</StatusLabel>
            ) : h.account_status === 'at_risk' ? (
              <StatusLabel tone="warning">At risk</StatusLabel>
            ) : (
              <StatusLabel tone="danger">Deactivated</StatusLabel>
            )}
          </span>
        )}
        {h.rating !== null && (
          <span className="flex items-center gap-2">
            <span className="text-ink-muted">Account health rating</span>
            <BandLabel band={h.rating} {...(h.rating === 'good' ? { label: 'Healthy' } : {})} />
          </span>
        )}
        <SignalLabel signal="Native" title="Straight from Amazon's report" />
      </div>
      <SimpleTable
        keyboardScroll
        label="Amazon metrics"
        head={[
          { label: 'Metric' },
          { label: 'Value', align: 'right' },
          { label: 'Band' },
          { label: 'Range', className: 'max-md:hidden' },
          { label: 'Thresholds' },
          { label: 'Period' },
        ]}
      >
        {h.metrics.map((m) => (
          <MetricRow key={m.key} m={m} />
        ))}
      </SimpleTable>
    </>
  );
}

function MetricRow({ m }: { m: AmazonMetric }) {
  const recovery = recoveryText(m);
  const t = thresholdText(m);
  return (
    <Fragment>
      <Tr className={cn(recovery && 'border-b-0')}>
        <Td className="font-medium whitespace-nowrap">{metricLabel(m.key)}</Td>
        <Td align="right">
          {m.value === null ? (
            <EmptyCell label="No figure from Amazon" />
          ) : (
            <span className="text-sm font-semibold">{metricValue(m.value, m.unit)}</span>
          )}
        </Td>
        <Td className="whitespace-nowrap">
          {m.band === null ? <EmptyCell label="No band" /> : <BandLabel band={m.band} />}
        </Td>
        <Td className="w-44 max-md:hidden">
          <Range m={m} />
        </Td>
        <Td className="num whitespace-nowrap">
          <Stack value={t.main} {...(t.sub ? { sub: t.sub } : {})} />
        </Td>
        <Td className="num whitespace-nowrap text-ink-muted">
          {m.period === null
            ? 'Open now'
            : `${formatUkDate(m.period.from)} to ${formatUkDate(m.period.to)}`}
        </Td>
      </Tr>
      {recovery && (
        <tr className="border-b border-divider last:border-0">
          <td colSpan={6} className="px-5 pb-3.5 text-13">
            <span className="flex items-start gap-2 text-ink-muted">
              <SignalLabel
                signal="Estimate"
                title="From OmniBridge's own merchant-fulfilled orders; Amazon's figure wins"
              />
              <span className="num">{recovery}</span>
            </span>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/**
 * How near the figure is to its thresholds: a dot on a short scale with a mark at each of them.
 * The value, the thresholds and the band are in words in the same row, so it is hidden from readers.
 */
function Range({ m }: { m: AmazonMetric }) {
  const r = rangeOf(m);
  const mark = 'absolute top-1/2 h-2.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full';
  return (
    <span aria-hidden className="relative block h-4 w-36">
      <span className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-[#e2e5ea]" />
      <span className={cn(mark, 'bg-warning')} style={{ left: `${String(r.atRisk)}%` }} />
      <span className={cn(mark, 'bg-danger')} style={{ left: `${String(r.critical)}%` }} />
      {r.value !== null && (
        <span
          className={cn(
            'absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card',
            m.band === null ? 'bg-ink-muted' : BAND[m.band].dot,
          )}
          style={{ left: `${String(r.value)}%` }}
        />
      )}
    </span>
  );
}
