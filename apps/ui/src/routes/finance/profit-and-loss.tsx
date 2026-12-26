/**
 * Profit and loss (PL-1 to PL-3) of the company in the switcher, or combined. A figure opens its
 * rows; what is not connected is never shown as 0, and what is left out is listed by itself.
 */
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Card, Figure } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { FigureButton, Statement, type StatementLine } from '../../components/Statement.tsx';
import { Switch } from '../../kit/Switch.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
import { formatPence } from '../../lib/format.ts';
import {
  figuresApi,
  type DayRange,
  type PnlFigure,
  type PnlRowsLine,
  type ProfitAndLoss,
} from './figures-api.ts';
import {
  FigureRowsDialog,
  LoadFailed,
  RangePicker,
  SourceNotes,
  useAccounts,
  useFinance,
  type OpenFigure,
} from './figures-parts.tsx';
import {
  leftOut,
  PNL_LINE,
  rangeDays,
  rangeProblem,
  rangeText,
  whereIncomeWent,
  type RangeSearch,
} from './figures-rules.ts';
import { counted } from '../sales-profit-rules.ts';
import { FinancePageShell, useCompanies, useCompanyFilter } from './parts.tsx';

export interface PnlSearch extends RangeSearch {
  compare?: true | undefined;
}

const route = getRouteApi('/finance/profit-and-loss');

export function ProfitAndLossPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/profit-and-loss' });
  const set = (patch: PnlSearch) =>
    void navigate({ search: (prev: PnlSearch) => ({ ...prev, ...patch }), replace: true });
  const company = useCompanyFilter();
  const range = rangeDays(search);
  const compare = search.compare === true;
  const ok = rangeProblem(range) === null;
  const q = useFinance(
    ['pnl', company, range.from, range.to, compare],
    () => figuresApi.profitAndLoss({ company_id: company, ...range, compare }),
    // Never the figures of the company or the dates chosen before, under the new name.
    { enabled: ok, fresh: true },
  );
  return (
    <FinancePageShell>
      <SourceNotes />
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <RangePicker search={search} onChange={set} />
        <span className="flex items-center gap-2 text-13">
          <Switch
            label="Compare with the period before"
            checked={compare}
            onChange={(on) => {
              set({ compare: on || undefined });
            }}
          />
          <span aria-hidden>Compare with the period before</span>
        </span>
      </div>
      {!ok ? null : q.isError ? (
        <Card>
          <LoadFailed what="The profit and loss" retry={() => void q.refetch()} />
        </Card>
      ) : !q.data ? (
        <Card>
          <LoadingRows rows={9} />
        </Card>
      ) : (
        <Pnl pnl={q.data} company={company} />
      )}
    </FinancePageShell>
  );
}

function Pnl({ pnl: d, company }: { pnl: ProfitAndLoss; company: string | undefined }) {
  const { account } = useAccounts();
  const { name } = useCompanies();
  const [figure, setFigure] = useState<OpenFigure | null>(null);
  const ranges: DayRange[] = [{ from: d.from, to: d.to }, ...(d.before ? [d.before] : [])];
  const who = company ? (name(company) ?? '') : 'Your companies combined';
  const open = (
    line: PnlRowsLine,
    title: string,
    of: { channel_account_id?: string | undefined; category_id?: string | undefined } = {},
    column = 0,
  ) => {
    const range = ranges[column] ?? { from: d.from, to: d.to };
    setFigure({
      title,
      sub: `${who} · ${rangeText(range)}`,
      key: ['pnl', company, line, of.channel_account_id, of.category_id, range.from, range.to],
      read: (page, limit) =>
        figuresApi.pnlRows({ company_id: company, line, ...of, ...range, page, limit }),
    });
  };
  const label = (f: PnlFigure) => {
    const of = f.channel_account_id
      ? (account(f.channel_account_id)?.name ?? 'an account that is gone')
      : f.category?.name;
    return of ? `${PNL_LINE[f.line]}: ${of}` : PNL_LINE[f.line];
  };
  const values = (now: number | null, before: number | null) => (d.before ? [now, before] : [now]);
  const line = (f: PnlFigure): StatementLine => ({
    label: label(f),
    values: values(f.amount_pence, f.before_pence),
    ...(f.amount_pence === null
      ? {
          missing: 'Not connected',
          note: 'Its cost is not known yet, so the profit below leaves it out',
        }
      : {
          onOpen: (column: number) => {
            open(
              f.line,
              label(f),
              {
                channel_account_id: f.channel_account_id ?? undefined,
                category_id: f.category?.id,
              },
              column,
            );
          },
        }),
  });
  const t = d.totals;
  const b = d.totals_before;
  const sum = (
    text: string,
    key: keyof typeof t,
    kind: 'subtotal' | 'total' = 'subtotal',
  ): StatementLine => ({ label: text, kind, values: values(t[key], b?.[key] ?? null) });
  const empty =
    [...d.income, ...d.cost_of_sales, ...d.overheads].every((f) => !f.amount_pence) &&
    [...d.income, ...d.cost_of_sales, ...d.overheads].every((f) => !f.before_pence);
  const left = leftOut(d);
  const was = (key: keyof typeof t) =>
    b ? { sub: `${formatPence(b[key])} the period before` } : {};
  if (empty && left.length === 0)
    return (
      <Card>
        <EmptyState
          title="Nothing in these dates"
          body={`${who} had no income and no costs in ${rangeText(d)}.`}
        />
      </Card>
    );
  return (
    <>
      <Card title={`${who}, ${rangeText(d)}`}>
        <div className="flex flex-wrap items-start gap-x-10 gap-y-4 px-5 py-4">
          <div>
            <div className="text-xs text-ink-muted">
              {t.net_profit_pence < 0 ? 'Loss' : 'Net profit'}
            </div>
            <div
              className={cn(
                'num mt-1 text-[28px] leading-8 font-semibold tracking-[-0.02em]',
                t.net_profit_pence < 0 && 'text-danger',
              )}
            >
              {formatPence(t.net_profit_pence)}
            </div>
            {b && (
              <div className="num mt-0.5 text-xs text-ink-muted">
                {formatPence(b.net_profit_pence)} the period before
              </div>
            )}
          </div>
          <Figure label="Income" value={formatPence(t.income_pence)} {...was('income_pence')} />
          <Figure
            label="Gross profit"
            value={formatPence(t.gross_profit_pence)}
            {...was('gross_profit_pence')}
          />
          <Figure
            label="Overheads"
            value={formatPence(t.overheads_pence)}
            {...was('overheads_pence')}
          />
        </div>
        <IncomeBar pnl={d} />
        <NotFinal pnl={d} />
      </Card>
      <Card>
        <Statement
          label="Profit and loss"
          columns={ranges.map(rangeText)}
          lines={[
            { label: 'Income', kind: 'heading' },
            ...d.income.map(line),
            sum('Total income', 'income_pence'),
            { label: 'Cost of sales', kind: 'heading' },
            ...d.cost_of_sales.map(line),
            sum('Total cost of sales', 'cost_of_sales_pence'),
            sum('Gross profit', 'gross_profit_pence'),
            { label: 'Overheads', kind: 'heading' },
            ...d.overheads.map(line),
            sum('Total overheads', 'overheads_pence'),
            sum('Net profit', 'net_profit_pence', 'total'),
          ]}
        />
        <p className="px-5 py-3 text-xs text-ink-muted">
          {d.basis === 'cogs'
            ? 'Product cost is counted when an item is sold.'
            : 'Product cost is counted when stock is bought.'}{' '}
          Amounts are without the VAT that is owed or claimed back.
        </p>
      </Card>
      {left.length > 0 && (
        <Card title="Left out">
          <ul aria-label="Left out" className="px-5 py-1">
            {left.map((l) => (
              <li
                key={l.key}
                className="flex items-start justify-between gap-6 border-b border-divider py-3 text-13 last:border-0"
              >
                <span>
                  {l.label}
                  <span className="block text-xs text-ink-muted">{l.why}</span>
                </span>
                {l.line ? (
                  <FigureButton
                    pence={l.pence}
                    of={l.label}
                    onClick={() => {
                      if (l.line) open(l.line, l.label);
                    }}
                  />
                ) : (
                  <span className="num">{formatPence(l.pence)}</span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {figure && (
        <FigureRowsDialog
          figure={figure}
          onClose={() => {
            setFigure(null);
          }}
        />
      )}
    </>
  );
}

/** What can still move the profit shown: lines without a cost, and lines at a stand-in VAT rate. */
function NotFinal({ pnl: d }: { pnl: ProfitAndLoss }) {
  const notes = [
    d.lines_without_cogs > 0 &&
      `${counted(d.lines_without_cogs, 'order line was', 'order lines were')} sold without a product cost. Their cost counts as 0, so the profit shown is too high.`,
    // PRF-5: the same lines the VAT settlement counts.
    d.lines_with_provisional_vat > 0 &&
      `${counted(d.lines_with_provisional_vat, 'order line has', 'order lines have')} no VAT rate yet, so a stand-in rate counts. Sales and profit can still change.`,
  ].filter((n) => n !== false);
  if (notes.length === 0) return null;
  return (
    <ul
      aria-label="What can still change"
      className="flex flex-col gap-2 border-t border-divider px-5 py-3.5"
    >
      {notes.map((n) => (
        <li key={n} className="num flex items-start gap-2 text-13 leading-[18px]">
          <TriangleAlert className="mt-px size-4 shrink-0 text-warning" aria-hidden />
          <span className="max-w-[80ch]">{n}</span>
        </li>
      ))}
    </ul>
  );
}

const SHADE = ['bg-side', 'bg-[#4a5261]', 'bg-[#7b8494]', 'bg-[#a4acb9]', 'bg-[#c6ccd5]'];

/** Where the income went, for the whole P&L: kinds of cost, never channels (EBAY-11). */
function IncomeBar({ pnl }: { pnl: ProfitAndLoss }) {
  const parts = whereIncomeWent(pnl);
  if (!parts) return null;
  const total = parts.reduce((s, p) => s + p.pence, 0);
  let shade = 0;
  const shown = parts.map((p) => ({
    ...p,
    className: p.profit ? 'bg-brand-600' : (SHADE[shade++] ?? 'bg-[#c6ccd5]'),
  }));
  return (
    <div className="border-t border-divider px-5 py-4">
      <h3 className="text-xs text-ink-muted">Where the income went</h3>
      <div aria-hidden className="mt-2 flex h-3 gap-0.5 overflow-hidden rounded-full">
        {shown.map((p) => (
          <span
            key={p.label}
            className={p.className}
            style={{ flexGrow: p.pence / total, flexBasis: 0 }}
          />
        ))}
      </div>
      <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-13">
        {shown.map((p) => (
          <div key={p.label} className="flex items-center gap-2">
            <span aria-hidden className={cn('size-2 rounded-full', p.className)} />
            <dt className="text-ink-muted">{p.label}</dt>
            <dd className="num font-medium">{formatPence(p.pence)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
