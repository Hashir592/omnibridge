import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { useAppState } from '../../app/session.tsx';
import { Card, Figure, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt, formatPence } from '../../lib/format.ts';
import { adsApi, type AdProduct, type AdsMetrics, type AdsSummary } from './api.ts';
import { Failed, Freshness, HowWorkedOut, Provisional } from './parts.tsx';
import { change, HOW, money, roas, share, type rangeQuery } from './rules.ts';

/** What the adverts cost and brought: the figures, how fresh they are, and each day. */
export function AdsFigures({
  query,
  title,
}: {
  query: ReturnType<typeof rangeQuery> & { ad_product?: AdProduct; campaign_id?: string };
  title: string;
}) {
  const { session, persona } = useAppState();
  const summary = useQuery({
    queryKey: ['ads', 'summary', persona, query],
    queryFn: () => adsApi.summary(query),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
  const d = summary.data;
  if (summary.isError)
    return (
      <Card>
        <Failed what="The figures" retry={() => void summary.refetch()} />
      </Card>
    );
  if (!d) return <div aria-busy className="h-[470px]" />;
  const against = query.compare === 'last_year' ? 'last year' : 'the period before';
  return (
    <div
      aria-busy={summary.isPlaceholderData || undefined}
      className={cn('flex flex-col gap-5', summary.isPlaceholderData && 'opacity-60')}
    >
      <Tiles d={d} title={title} against={against} />
      <AdsChart d={d} />
    </div>
  );
}

function Delta({
  now,
  before,
  against,
}: {
  now: number | null;
  before: number | null;
  against: string;
}) {
  const c = change(now, before);
  if (c === null) return <span>Nothing to compare</span>;
  const Icon = c.startsWith('+') ? ArrowUpRight : c.startsWith('−') ? ArrowDownRight : Minus;
  return (
    <span className="inline-flex items-center gap-1" title={`Compared with ${against}`}>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {c}
      <span className="sr-only"> compared with {against}</span>
    </span>
  );
}

function Tiles({ d, title, against }: { d: AdsSummary; title: string; against: string }) {
  const { metrics: m, before: b } = d;
  const tiles: Array<[how: string, label: string, now: string, was: string]> = [
    ['acos', 'ACOS', share(m.acos_bp), share(b.acos_bp)],
    ['roas', 'ROAS', roas(m.roas_hundredths), roas(b.roas_hundredths)],
    ['orders', 'Orders', formatInt(m.orders), formatInt(b.orders)],
    ['clicks', 'Clicks', formatInt(m.clicks), formatInt(b.clicks)],
    ['cpc', 'Cost per click', money(m.cpc_pence), money(b.cpc_pence)],
    ['ctr', 'Click rate', share(m.ctr_bp), share(b.ctr_bp)],
  ];
  const big = (key: 'spend_pence' | 'sales_pence', label: string, dot: ReactNode) => (
    <div className="min-w-0">
      <p className="flex items-center gap-1.5 text-13 text-ink-muted">
        {dot}
        {label}
      </p>
      <p className="num mt-1 text-[22px] leading-7 xl:text-[26px] xl:leading-8 font-semibold tracking-[-0.02em]">
        {formatPence(m[key])}
      </p>
      <p className="num mt-1 text-xs text-ink-muted">
        <Delta now={m[key]} before={b[key]} against={against} />
      </p>
    </div>
  );
  return (
    <Card>
      <div className="grid lg:grid-cols-2 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className="flex flex-col gap-4 border-b border-divider px-5 py-5 lg:border-r lg:border-b-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{title}</h2>
            {d.provisional && <Provisional />}
          </div>
          <div className="grid grid-cols-2 gap-5">
            {big('spend_pence', 'Spend', <Dot className="bg-[#3D4552]" />)}
            {big('sales_pence', 'Sales from adverts', <Dot className="bg-brand-600" />)}
          </div>
          <p className="text-13">
            {m.roas_hundredths === null
              ? 'Nothing was spent on adverts in this period.'
              : m.sales_pence === 0
                ? 'No sales came from the adverts in this period.'
                : `Every £1 spent on adverts brought £${roas(m.roas_hundredths)} of sales.`}
          </p>
        </div>
        <div className="grid grid-cols-2 content-center gap-x-6 gap-y-5 px-5 py-5 sm:grid-cols-3">
          {tiles.map(([how, label, value, was]) => (
            <Figure
              key={how}
              label={<span title={HOW[how]}>{label}</span>}
              value={value}
              sub={<span title={`In ${against}`}>was {was}</span>}
            />
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-2 border-t border-divider px-5 py-3">
        {d.freshness && <Freshness f={d.freshness} range={d.range} />}
        <HowWorkedOut />
      </div>
    </Card>
  );
}

const Dot = ({ className }: { className: string }) => (
  <span aria-hidden className={cn('size-2.5 rounded-[3px]', className)} />
);

/** Petrol for the sales, graphite for the spend; both are money, so they share one scale. */
const SALES = '#0F766E';
const SPEND = '#3D4552';
const axisMoney = (pence: number) =>
  pence >= 100_000 ? `£${(pence / 100_000).toFixed(1)}k` : `£${String(Math.round(pence / 100))}`;

function AdsChart({ d }: { d: AdsSummary }) {
  const [asTable, setAsTable] = useState(false);
  const rows = d.series.map((s, at) => ({ at, ...s }));
  const from = d.freshness?.provisional_from ?? null;
  const first = from === null ? -1 : rows.findIndex((r) => r.day >= from);
  const day = (at: number) => rows[at]?.day ?? '';
  return (
    <Card
      title="Spend and sales by day"
      aside={
        <>
          <span className="hidden items-center gap-4 text-xs text-ink-muted sm:flex">
            <span className="inline-flex items-center gap-1.5">
              <Dot className="bg-brand-600" /> Sales
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Dot className="bg-[#3D4552]" /> Spend
            </span>
            {first >= 0 && (
              <span className="inline-flex items-center gap-1.5">
                <Dot className="border border-dashed border-[#b9bfc8] bg-[#F1F3F6]" /> Provisional
              </span>
            )}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setAsTable((v) => !v);
            }}
          >
            {asTable ? 'Show chart' : 'Show table'}
          </Button>
        </>
      }
    >
      {asTable ? (
        <div className="max-h-[260px] overflow-y-auto">
          <SimpleTable
            keyboardScroll
            label="Spend and sales by day"
            head={[
              { label: 'Day' },
              { label: 'Spend', align: 'right' },
              { label: 'Sales', align: 'right' },
              { label: 'ACOS', align: 'right' },
              { label: 'Clicks', align: 'right' },
              { label: 'Orders', align: 'right' },
            ]}
          >
            {[...rows].reverse().map((r) => (
              <Tr key={r.day} className="h-10">
                <Td>
                  <span className="num inline-flex items-center gap-2">
                    {formatUkDate(r.day)}
                    {from !== null && r.day >= from && <Provisional />}
                  </span>
                </Td>
                <Td align="right">{formatPence(r.metrics.spend_pence)}</Td>
                <Td align="right">{formatPence(r.metrics.sales_pence)}</Td>
                <Td align="right">{share(r.metrics.acos_bp)}</Td>
                <Td align="right">{formatInt(r.metrics.clicks)}</Td>
                <Td align="right">{formatInt(r.metrics.orders)}</Td>
              </Tr>
            ))}
          </SimpleTable>
        </div>
      ) : (
        <div
          className="h-[260px] px-2 pt-4 pb-2"
          role="img"
          aria-label={`Spend and sales by day, ${String(rows.length)} days. Use Show table for the figures.`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 4, right: 16, bottom: 0, left: 4 }}>
              <CartesianGrid vertical={false} stroke="#ECEEF2" />
              {first >= 0 && (
                <ReferenceArea
                  x1={first}
                  x2={rows.length - 1}
                  fill="#F1F3F6"
                  fillOpacity={1}
                  ifOverflow="hidden"
                />
              )}
              <XAxis
                dataKey="at"
                type="number"
                domain={[0, Math.max(1, rows.length - 1)]}
                tickFormatter={(at: number) => day(at).slice(5).split('-').reverse().join('/')}
                allowDecimals={false}
                tickCount={8}
                tick={{ fontSize: 12, fill: '#5C6370' }}
                tickLine={false}
                axisLine={{ stroke: '#DDE1E7' }}
                minTickGap={24}
              />
              <YAxis
                tickFormatter={axisMoney}
                tick={{ fontSize: 12, fill: '#5C6370' }}
                tickLine={false}
                axisLine={false}
                width={52}
              />
              <Tooltip content={(p: TooltipContentProps) => <Tip {...p} from={from} />} />
              <Area
                dataKey={(r: { metrics: AdsMetrics }) => r.metrics.sales_pence}
                stroke={SALES}
                strokeWidth={2}
                fill={SALES}
                fillOpacity={0.1}
                type="monotone"
                dot={rows.length === 1}
                isAnimationActive={false}
              />
              <Line
                dataKey={(r: { metrics: AdsMetrics }) => r.metrics.spend_pence}
                stroke={SPEND}
                strokeWidth={2}
                type="monotone"
                dot={rows.length === 1}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}

function Tip({ active, payload, from }: TooltipContentProps & { from: string | null }) {
  const r = payload[0]?.payload as { day: string; metrics: AdsMetrics } | undefined;
  if (!active || !r) return null;
  const line = (label: string, value: string) => (
    <div className="flex justify-between gap-6">
      <span className="text-ink-muted">{label}</span>
      <span className="num font-medium">{value}</span>
    </div>
  );
  return (
    <div className="min-w-48 rounded-card border border-border bg-card px-3 py-2.5 text-13 shadow-pop">
      <p className="num mb-1.5 flex items-center gap-2 font-semibold">
        {formatUkDate(r.day)}
        {from !== null && r.day >= from && <Provisional />}
      </p>
      {line('Sales', formatPence(r.metrics.sales_pence))}
      {line('Spend', formatPence(r.metrics.spend_pence))}
      {line('ACOS', share(r.metrics.acos_bp))}
      {line('Orders', formatInt(r.metrics.orders))}
    </div>
  );
}
