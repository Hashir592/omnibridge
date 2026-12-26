import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { ArrowDownRight, ArrowUpRight, Download, Minus, TriangleAlert } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { saveFile } from '../auth/api.ts';
import { Card, Figure, PageHeader } from '../components/Card.tsx';
import { Statement } from '../components/Statement.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { SignalLabel } from '../kit/Badge.tsx';
import { Button } from '../kit/Button.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { Field } from '../kit/Field.tsx';
import { Select } from '../kit/Select.tsx';
import { Tabs } from '../kit/Tabs.tsx';
import { useToast } from '../kit/Toast.tsx';
import { ErrorState } from '../kit/states.tsx';
import { ViewTabs } from '../kit/table/Toolbar.tsx';
import { cn } from '../lib/cn.ts';
import { addDays, formatUkDate, todayLondon } from '../lib/dates.ts';
import { formatInt, formatPence } from '../lib/format.ts';
import {
  profitApi,
  type ProfitBreakdownBy,
  type ProfitQuery,
  type ProfitSummary,
} from './sales-profit-api.ts';
import { ProfitBreakdown } from './sales-profit-breakdown.tsx';
import { ProfitClusters } from './sales-profit-clusters.tsx';
import { ProfitChart } from './sales-profit-chart.tsx';
import {
  counted,
  percent,
  periodProblem,
  profitQuery,
  type SalesProfitSearch,
} from './sales-profit-rules.ts';

export type { SalesProfitSearch } from './sales-profit-rules.ts';

const route = getRouteApi('/sales-profit');

const PERIODS: Array<{ id: ProfitQuery['period']; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last_7_days', label: '7 days' },
  { id: 'last_30_days', label: '30 days' },
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'this_quarter', label: 'This quarter' },
  { id: 'custom', label: 'Custom' },
];

const COMPARE = [
  { value: 'previous', label: 'Previous period' },
  { value: 'last_year', label: 'Same period last year' },
];

const BREAKDOWNS: Array<{ value: ProfitBreakdownBy; label: string; content: null }> = [
  { value: 'company', label: 'By company', content: null },
  { value: 'channel_account', label: 'By channel account', content: null },
  { value: 'sku', label: 'By Master SKU', content: null },
  { value: 'cluster', label: 'By cluster', content: null },
];

const days = (r: ProfitSummary['range']) =>
  r.from === r.to ? formatUkDate(r.from) : `${formatUkDate(r.from)} to ${formatUkDate(r.to)}`;

export function SalesProfitPage() {
  return (
    <TabGate tab="sales-profit">
      <SalesProfit />
    </TabGate>
  );
}

function SalesProfit() {
  const search: SalesProfitSearch = route.useSearch();
  const navigate = useNavigate({ from: '/sales-profit' });
  const toast = useToast();
  const { session, persona, companyId, company } = useAppState();
  const [exporting, setExporting] = useState(false);
  const compare = search.compare ?? 'previous';
  const by = search.by ?? 'company';
  const problem = periodProblem(search);
  const q = profitQuery(search, companyId === 'all' ? undefined : companyId);

  const set = useCallback(
    (patch: Partial<SalesProfitSearch>) =>
      void navigate({
        search: (prev: SalesProfitSearch) => ({ ...prev, page: undefined, ...patch }),
        replace: true,
      }),
    [navigate],
  );
  const setPage = useCallback(
    (page: number) => {
      set({ page: page === 1 ? undefined : page });
    },
    [set],
  );
  const setPeriod = (period: ProfitQuery['period']) => {
    const dates =
      period === 'custom'
        ? { from: addDays(todayLondon(), -29), to: todayLondon() }
        : { from: undefined, to: undefined };
    set({ period: period === 'last_30_days' ? undefined : period, ...dates });
  };

  const summary = useQuery({
    queryKey: ['sales-profit', 'summary', persona, q],
    queryFn: () => profitApi.summary(q),
    placeholderData: keepPreviousData,
    enabled: !!session && problem === null,
  });
  const d = summary.data;
  const exportCsv = async () => {
    setExporting(true);
    try {
      const r = await profitApi.exportCsv({ ...q, by });
      if (!r.ok) throw new Error(String(r.status));
      const name = BREAKDOWNS.find((b) => b.value === by)
        ?.label.toLowerCase()
        .replaceAll(' ', '-');
      const range = d ? `-${d.range.from}-to-${d.range.to}` : '';
      saveFile(r.body as Blob, `sales-profit-${name ?? by}${range}.csv`);
    } catch {
      toast({
        title: 'The export could not be downloaded',
        description: 'Try again in a few minutes.',
        tone: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  const scope = (ids: string[]) =>
    ids.length === 1
      ? (company(ids[0] ?? '')?.tradingName ?? '1 company')
      : `Combined, ${String(ids.length)} companies`;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          title="Sales & Profit"
          sub={
            d && (
              <>
                {days(d.range)}, {scope(d.company_ids)}. Compared with {days(d.before_range)}
              </>
            )
          }
          actions={
            <>
              <div className="w-56">
                <Select
                  label="Compare with"
                  options={COMPARE}
                  value={compare}
                  onChange={(v) => {
                    set({ compare: v === 'last_year' ? 'last_year' : undefined });
                  }}
                />
              </div>
              <Button
                icon={<Download />}
                busy={exporting}
                disabled={problem !== null}
                onClick={() => void exportCsv()}
              >
                Export CSV
              </Button>
            </>
          }
        />
        <div className="mt-4">
          <ViewTabs label="Period" value={q.period} onChange={setPeriod} tabs={PERIODS} />
        </div>
        {search.period === 'custom' && (
          <div className="mt-3 flex flex-wrap items-start gap-3">
            <Field label="From">
              <DatePicker
                value={search.from ?? null}
                onChange={(from) => {
                  if (from !== null) set({ from });
                }}
              />
            </Field>
            <Field label="To" error={problem ?? undefined}>
              <DatePicker
                value={search.to ?? null}
                onChange={(to) => {
                  if (to !== null) set({ to });
                }}
              />
            </Field>
          </div>
        )}

        {summary.isError ? (
          <Card className="mt-4">
            <ErrorState
              title="Figures could not load"
              body="The server did not answer. Try again in a few minutes."
              action={{ label: 'Try again', onClick: () => void summary.refetch() }}
            />
          </Card>
        ) : d ? (
          <div
            aria-busy={summary.isPlaceholderData || undefined}
            className={cn(summary.isPlaceholderData && 'opacity-60')}
          >
            <Figures
              d={d}
              compareName={compare === 'previous' ? 'previous period' : 'same period last year'}
            />
          </div>
        ) : (
          <div aria-busy={problem === null} className="mt-4 h-96" />
        )}

        {problem === null && !!session && (
          <Card className="mt-5">
            <div className="px-5 pt-2">
              <Tabs<ProfitBreakdownBy>
                label="Breakdown"
                value={by}
                onChange={(v) => {
                  set({ by: v === 'company' ? undefined : v });
                }}
                items={BREAKDOWNS}
              />
            </div>
            <ProfitBreakdown
              query={q}
              by={by}
              page={search.page ?? 1}
              size={search.size ?? 50}
              onPage={setPage}
              onSize={(size) => {
                set({ size: size === 50 ? undefined : size });
              }}
            />
            {by === 'cluster' && <ProfitClusters />}
            <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
              {by === 'sku'
                ? "Allocated estimate: an order's fees and label cost are shared over its items by net sales."
                : 'Channels are compared on money and margin only.'}
            </p>
          </Card>
        )}
      </div>
    </div>
  );
}

function Delta({ cur, prev, against }: { cur: number; prev: number; against: string }) {
  if (prev === 0) return <span>No figures for the {against}</span>;
  const p = ((cur - prev) / Math.abs(prev)) * 100;
  const Icon = Math.abs(p) < 0.05 ? Minus : p > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className="inline-flex items-center gap-1">
      <Icon className="size-3.5" aria-hidden />
      {p > 0 ? '+' : p < 0 ? '−' : ''}
      {Math.abs(p).toFixed(1)}% vs {against}
    </span>
  );
}

function Figures({ d, compareName }: { d: ProfitSummary; compareName: string }) {
  const { current: c, before: p, signals } = d;
  const mark = (
    <>
      {signals.fees_estimated && (
        <SignalLabel signal="Estimate" title="The VAT in some fees was worked out here" />
      )}
      {signals.orders_without_fees > 0 && (
        <SignalLabel signal="Provisional" title="Some orders have no channel fees yet" />
      )}
    </>
  );
  const adMark = signals.ad_spend_provisional && (
    <SignalLabel signal="Provisional" title="Amazon still corrects the ad spend of the last days" />
  );
  const against = (cur: number, prev: number) => (
    <Delta cur={cur} prev={prev} against={compareName} />
  );

  return (
    <>
      <Card className="mt-4">
        <div className="grid grid-cols-2 gap-x-3 gap-y-4 px-4 py-4 max-sm:[&_.text-lg]:text-base sm:gap-x-6 sm:px-5 md:grid-cols-3 lg:grid-cols-6">
          <Figure
            label="Gross sales"
            value={formatPence(c.gross_sales_pence)}
            sub={against(c.gross_sales_pence, p.gross_sales_pence)}
          />
          <Figure label="Orders" value={formatInt(c.orders)} sub={against(c.orders, p.orders)} />
          <Figure label="Units" value={formatInt(c.units)} sub={against(c.units, p.units)} />
          <Figure
            label="Refunds"
            value={formatPence(c.refunds_pence)}
            sub={against(c.refunds_pence, p.refunds_pence)}
          />
          <Figure
            label="Contribution profit"
            value={
              <span className={cn(c.contribution_profit_pence < 0 && 'text-danger')}>
                {formatPence(c.contribution_profit_pence)}
              </span>
            }
            sub={
              <>
                {against(c.contribution_profit_pence, p.contribution_profit_pence)}
                <span className="mt-1 flex flex-wrap gap-1">
                  {mark}
                  {signals.orders_without_fees === 0 && adMark}
                </span>
              </>
            }
          />
          <Figure
            label="Margin"
            value={percent(c.margin_bp)}
            sub={
              <>
                Of sales after VAT
                <br />
                {percent(p.margin_bp)} in the {compareName}
              </>
            }
          />
        </div>
        <NotFinal signals={signals} />
      </Card>

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <ProfitChart d={d} compareName={compareName} />
        <Card title="How contribution profit is made">
          <Statement
            label="Contribution profit"
            columns={['This period']}
            lines={[
              { label: 'Gross sales', values: [c.gross_sales_pence] },
              { label: 'Less refunds', values: [-c.refunds_pence] },
              { label: 'Less output VAT', values: [-c.output_vat_pence] },
              {
                label: 'Less channel fees',
                note: 'Net of reclaimable VAT',
                values: [-c.channel_fees_pence],
                signal: mark,
              },
              c.ad_spend_pence === null
                ? { label: 'Less ad spend', note: 'Not connected', values: [null] }
                : {
                    label: 'Less ad spend',
                    note: 'From Amazon’s advert reports, on the day of the click',
                    values: [-c.ad_spend_pence],
                    signal: adMark,
                  },
              { label: 'Less COGS', note: 'From order-line snapshots', values: [-c.cogs_pence] },
              { label: 'Less label cost', values: [-c.label_cost_pence] },
              {
                label: 'Contribution profit',
                kind: 'total',
                values: [c.contribution_profit_pence],
              },
            ]}
          />
          <p className="px-5 py-3 text-xs text-ink-muted">
            Overheads are not included. They are in the Finance P&L.
          </p>
        </Card>
      </div>
    </>
  );
}

/** PRF-5: what the figures still miss, as plain lines. */
function NotFinal({ signals: s }: { signals: ProfitSummary['signals'] }) {
  const notes = [
    s.orders_without_fees > 0 &&
      `${counted(s.orders_without_fees, 'order has', 'orders have')} no channel fees yet, so the fees and the profit will still change.`,
    s.lines_without_cogs > 0 &&
      `${counted(s.lines_without_cogs, 'order line has', 'order lines have')} no COGS, so the cost counts as £0.00.`,
    s.labels_without_cost > 0 &&
      `${counted(s.labels_without_cost, 'label has', 'labels have')} no price in the cost table, so the cost counts as £0.00.`,
    s.lines_with_provisional_vat > 0 &&
      `${counted(s.lines_with_provisional_vat, 'unmapped order line counts', 'unmapped order lines count')} at the default VAT rate until mapped.`,
    s.ad_spend_provisional &&
      'Amazon still corrects the ad spend of the last days, so it and the profit can still change.',
  ].filter((n) => n !== false);
  if (notes.length === 0) return null;
  return (
    <ul
      aria-label="Not final yet"
      className="flex flex-col gap-1.5 border-t border-divider px-5 py-3 text-13"
    >
      {notes.map((n) => (
        <li key={n} className="flex items-start gap-2">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <span>{n}</span>
        </li>
      ))}
    </ul>
  );
}
