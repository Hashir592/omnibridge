import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Award, CircleCheck, Hourglass, OctagonAlert, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  ebayServiceApi,
  type EbayHealthCard,
  type EbayMetric,
  type EbaySellerLevel,
} from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { DataAge } from '../../components/DataAge.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SignalLabel, StatusLabel } from '../../kit/Badge.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { EmptyCell } from '../../kit/table/cells.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDate, formatDateTime, formatInt } from '../../lib/format.ts';
import { EBAY_METRIC_LABELS, LEVEL_LABEL, aroundDay, metricOf } from './ebay-rules.ts';
import { AccountTitle, HealthFailed, HealthShell } from './parts.tsx';
import { metricValue } from './rules.ts';

/** HLT-2: one card per eBay account. Nothing of Amazon is on this page (HLT-3, AT-22). */
export function EbayHealthPage() {
  const { accounts } = useSearch({ from: '/account-health/ebay' });
  return (
    <HealthShell filtered={accounts ? '/account-health/ebay' : undefined}>
      <Cards ids={accounts} />
    </HealthShell>
  );
}

function Cards({ ids }: { ids: string | undefined }) {
  const { session, persona, companyId } = useAppState();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ['ebay-health', persona, companyId],
    queryFn: () => ebayServiceApi.health(companyId === 'all' ? undefined : companyId),
    enabled: !!session,
  });
  const admin = session?.user.isAdmin === true;
  if (q.isError) return <HealthFailed retry={() => void q.refetch()} />;
  if (!q.data)
    return (
      <Card>
        <LoadingRows rows={5} />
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
          title={companyId === 'all' ? 'No eBay accounts yet' : 'No eBay accounts for this company'}
          body={
            admin
              ? 'Each connected eBay account gets a card here with its seller level and metrics.'
              : 'Your admin connects eBay accounts. Each one gets a card here.'
          }
          action={
            admin
              ? { label: 'Open Connections', onClick: () => void navigate({ to: '/connections' }) }
              : undefined
          }
        />
      </Card>
    );
  return (
    <div className="flex flex-col gap-5">
      {visible.map((h) => (
        <EbayCard key={h.channel_account_id} h={h} />
      ))}
    </div>
  );
}

/** The three levels are eBay's own words, for the seller and for each metric. */
const LEVEL = {
  top_rated: { tone: 'success', icon: Award },
  above_standard: { tone: 'info', icon: CircleCheck },
  below_standard: { tone: 'danger', icon: OctagonAlert },
} as const;

function Level({ level, strong }: { level: EbaySellerLevel; strong?: boolean }) {
  const l = LEVEL[level];
  return (
    <StatusLabel tone={l.tone} icon={l.icon}>
      <span className={cn(strong && 'text-sm font-semibold')}>{LEVEL_LABEL[level]}</span>
    </StatusLabel>
  );
}

export function EbayCard({ h }: { h: EbayHealthCard }) {
  return (
    <Card
      title={<AccountTitle id={h.channel_account_id} />}
      aside={
        h.updated_at !== null && (
          <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
            {h.read_failed_at !== null && (
              <StatusLabel tone="warning">
                <span title={formatDateTime(h.read_failed_at)}>
                  eBay&apos;s last answer could not be read, so these figures are older
                </span>
              </StatusLabel>
            )}
            <DataAge at={h.updated_at} />
          </span>
        )
      }
    >
      {h.updated_at === null ? <Waiting failed={h.read_failed_at} /> : <Figures h={h} />}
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
            ? 'The first read is on its way'
            : 'eBay’s first answer could not be read'}
        </p>
        <p className="num mt-0.5 text-13 text-ink-muted">
          {failed === null
            ? 'OmniBridge asks eBay for the seller level and metrics after an account is connected. They appear here once they are in.'
            : `It came on ${formatDateTime(failed)}. The figures appear here once an answer can be read.`}
        </p>
      </div>
    </div>
  );
}

function Summary({ label, sub, children }: { label: string; sub: string; children: ReactNode }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-1.5 flex h-5 items-center">{children}</dd>
      <dd className="num mt-1.5 text-xs text-ink-muted">{sub}</dd>
    </div>
  );
}

function Figures({ h }: { h: EbayHealthCard }) {
  const evaluated = h.current?.evaluated_at;
  return (
    <>
      <dl className="grid divide-divider border-b border-divider max-md:divide-y md:grid-cols-3 md:divide-x">
        <Summary
          label="Seller level now"
          sub={
            !h.current
              ? 'eBay has not evaluated this account yet'
              : evaluated
                ? `Evaluated on ${formatDate(evaluated)}`
                : 'From eBay’s last evaluation'
          }
        >
          {h.current ? <Level level={h.current.level} strong /> : <EmptyCell label="No level" />}
        </Summary>
        <Summary label="Projected level" sub="If eBay evaluated today">
          {h.projected ? (
            <Level level={h.projected.level} strong />
          ) : (
            <EmptyCell label="No level" />
          )}
        </Summary>
        <Summary label="Next evaluation" sub="eBay evaluates once a month">
          {h.next_evaluation === null ? (
            <EmptyCell label="Not known" />
          ) : (
            <span className="num text-sm font-semibold">{aroundDay(h.next_evaluation)}</span>
          )}
        </Summary>
      </dl>
      <Metrics h={h} />
      <p className="flex flex-wrap items-center gap-2 border-t border-divider px-5 py-3 text-xs text-ink-muted">
        <SignalLabel signal="Native" title="Straight from eBay" />
        Levels and figures are eBay&apos;s own. OmniBridge adds no score.
      </p>
    </>
  );
}

const head = 'px-4 font-medium whitespace-nowrap first:pl-5 last:pr-5';
const edge = 'border-l border-divider';

/** The current and the projected cycle of one account, side by side. */
function Metrics({ h }: { h: EbayHealthCard }) {
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="eBay metrics">
      <table aria-label="eBay metrics" className="w-full min-w-[820px] border-collapse text-13">
        <thead className="bg-rail text-left text-xs text-ink-muted">
          <tr className="h-8">
            <th scope="col" rowSpan={2} className={cn(head, 'w-[30%]')}>
              Metric
            </th>
            <th scope="colgroup" colSpan={2} className={cn(head, edge, 'pt-1 text-ink')}>
              Current
            </th>
            <th scope="colgroup" colSpan={2} className={cn(head, edge, 'pt-1 text-ink')}>
              Projected
            </th>
          </tr>
          <tr className="h-7">
            {['current', 'projected'].flatMap((cycle) => [
              <th
                key={`${cycle}-rate`}
                scope="col"
                className={cn(head, edge, 'w-[13%] pb-1 text-right')}
              >
                Rate
              </th>,
              <th key={`${cycle}-level`} scope="col" className={cn(head, 'pb-1')}>
                Level it meets
              </th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {EBAY_METRIC_LABELS.map(({ key, label }) => (
            <tr key={key} className="h-14 border-t border-divider">
              <th scope="row" className="pr-4 pl-5 text-left font-medium">
                {label}
              </th>
              <Cycle m={metricOf(h.current, key)} />
              <Cycle m={metricOf(h.projected, key)} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One metric in one cycle. A figure eBay does not give is a dash, never 0. */
function Cycle({ m }: { m: EbayMetric | undefined }) {
  const value = m?.value ?? null;
  const count = m?.count ?? null;
  const of = m?.of ?? null;
  const level = m?.level ?? null;
  const period = m?.period ?? null;
  return (
    <>
      <td className={cn('num px-4 text-right', edge)}>
        <span className="flex flex-col">
          {value === null ? (
            <EmptyCell label="No figure from eBay" />
          ) : (
            <span className="text-sm leading-[18px] font-semibold">
              {metricValue(value, 'percent')}
            </span>
          )}
          {count !== null && (
            <span className="text-xs leading-4 whitespace-nowrap text-ink-muted">
              {formatInt(count)}
              {of !== null && ` of ${formatInt(of)}`}
            </span>
          )}
        </span>
      </td>
      <td className="px-4 last:pr-5">
        <span className="flex flex-col">
          {level === null ? <EmptyCell label="No level from eBay" /> : <Level level={level} />}
          {period !== null && (
            <span className="num pl-[22px] text-xs leading-4 whitespace-nowrap text-ink-muted">
              {formatUkDate(period.from)} to {formatUkDate(period.to)}
            </span>
          )}
        </span>
      </td>
    </>
  );
}
