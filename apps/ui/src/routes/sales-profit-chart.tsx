import { useState, type ReactNode } from 'react';
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { Card, SimpleTable, Stack, Td, Tr } from '../components/Card.tsx';
import { Button } from '../kit/Button.tsx';
import { formatUkDate } from '../lib/dates.ts';
import { formatPence } from '../lib/format.ts';
import type { ProfitSummary } from './sales-profit-api.ts';
import { chartRows, type ChartRow } from './sales-profit-rules.ts';

/** Chart colours: petrol for this period, a recessive dashed grey for the comparison. */
/** The --color-brand-600 token; the legend swatch uses the same token as a class. */
const CURRENT = '#0F766E';
const COMPARE_INK = '#8C939E';

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const axisMoney = (pence: number) => {
  const pounds = pence / 100;
  return Math.abs(pounds) >= 1000
    ? `£${(pounds / 1000).toFixed(pounds % 1000 === 0 ? 0 : 1)}k`
    : `£${String(Math.round(pounds))}`;
};
const pence = (v: number | undefined) => (v === undefined ? '-' : formatPence(v));

/** PRF-3: both ranges by day. Their days are paired by position, as months differ in length. */
export function ProfitChart({ d, compareName }: { d: ProfitSummary; compareName: string }) {
  const [asTable, setAsTable] = useState(false);
  const rows = chartRows(d.series, d.before_series);
  const dayAt = (at: number) => rows[at]?.current?.day ?? rows[at]?.before?.day;
  return (
    <Card
      title="Contribution profit by day"
      aside={
        <>
          <span className="hidden items-center gap-3 text-xs text-ink-muted sm:flex">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2.5 rounded-[3px] bg-brand-600" />
              This period
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="h-0 w-4 border-t-2 border-dashed border-[#8C939E]" />
              {capital(compareName)}
            </span>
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
        <div className="max-h-[300px] overflow-y-auto">
          <SimpleTable
            label="Contribution profit by day"
            head={[
              { label: 'Day' },
              { label: 'Gross sales', align: 'right' },
              { label: 'Contribution profit', align: 'right' },
              { label: capital(compareName), align: 'right' },
            ]}
          >
            {rows.map((r) => (
              <Tr key={r.at}>
                <Td>
                  <span className="num">{r.current ? formatUkDate(r.current.day) : '-'}</span>
                </Td>
                <Td align="right">{pence(r.current?.figures.gross_sales_pence)}</Td>
                <Td align="right">{pence(r.current?.figures.contribution_profit_pence)}</Td>
                <Td align="right">
                  <Stack
                    value={pence(r.before?.figures.contribution_profit_pence)}
                    sub={r.before && formatUkDate(r.before.day)}
                  />
                </Td>
              </Tr>
            ))}
          </SimpleTable>
        </div>
      ) : (
        <div
          className="h-[300px] px-2 pt-4 pb-2"
          role="img"
          aria-label={`Contribution profit by day, ${String(d.series.length)} days. Use Show table for the figures.`}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={rows}
              margin={{ top: 4, right: 12, bottom: 0, left: 4 }}
              barCategoryGap={d.series.length > 40 ? 1 : 3}
            >
              <CartesianGrid vertical={false} stroke="#ECEEF2" />
              <XAxis
                dataKey="at"
                tickFormatter={(at: number) =>
                  dayAt(at)?.slice(5).split('-').reverse().join('/') ?? ''
                }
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
              <Tooltip
                cursor={{ fill: '#F5F7F9' }}
                content={(props: TooltipContentProps) => (
                  <ChartTip {...props} compareName={compareName} />
                )}
              />
              <Bar
                dataKey={(r: ChartRow) => r.current?.figures.contribution_profit_pence ?? null}
                fill={CURRENT}
                radius={[4, 4, 0, 0]}
                maxBarSize={28}
                isAnimationActive={false}
              />
              <Line
                dataKey={(r: ChartRow) => r.before?.figures.contribution_profit_pence ?? null}
                stroke={COMPARE_INK}
                strokeWidth={2}
                strokeDasharray="4 3"
                dot={false}
                type="monotone"
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}

function ChartTip({ active, payload, compareName }: TooltipContentProps & { compareName: string }) {
  const row = payload[0]?.payload as ChartRow | undefined;
  if (!active || !row) return null;
  const { current, before } = row;
  const line = (label: ReactNode, v: number) => (
    <div className="flex justify-between gap-6">
      <span className="text-ink-muted">{label}</span>
      <span className="num font-medium">{formatPence(v)}</span>
    </div>
  );
  return (
    <div className="min-w-56 rounded-card border border-border bg-card px-3 py-2.5 text-13 shadow-pop">
      {current && (
        <>
          <p className="num mb-1.5 font-semibold">{formatUkDate(current.day)}</p>
          {line('Contribution profit', current.figures.contribution_profit_pence)}
          {line('Gross sales', current.figures.gross_sales_pence)}
        </>
      )}
      {before &&
        line(
          `${capital(compareName)}, ${formatUkDate(before.day)}`,
          before.figures.contribution_profit_pence,
        )}
    </div>
  );
}
