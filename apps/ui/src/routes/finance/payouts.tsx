/** Payouts (FEE-4): what each channel paid, and one payout with the rows it is made of. */
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Card, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { Statement } from '../../components/Statement.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { dayChips, ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import { figuresApi, type Payout, type PayoutRow } from './figures-api.ts';
import {
  AccountCell,
  AccountFilter,
  BackLink,
  DaysFilter,
  LoadFailed,
  Missing,
  OrderLink,
  SourceNotes,
  useAccountChoice,
  useAccounts,
  useFinance,
} from './figures-parts.tsx';
import { PAYOUT_KIND, PAYOUT_STATE } from './figures-rules.ts';
import {
  CompanyCell,
  FinancePageShell,
  FinanceShell,
  Totals,
  useCompanyFilter,
  useFirstPageWhenEmpty,
} from './parts.tsx';

export interface PayoutsSearch {
  account?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}
export interface PayoutSearch {
  kind?: PayoutRow['kind'] | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const list = getRouteApi('/finance/payouts');
const one = getRouteApi('/finance/payouts/$payoutId');

const period = (p: Payout) =>
  p.period_from && p.period_to
    ? `${formatUkDate(p.period_from)} to ${formatUkDate(p.period_to)}`
    : p.period_from
      ? `From ${formatUkDate(p.period_from)}`
      : 'No period given';

function Unexplained({ pence }: { pence: number }) {
  return (
    <span className="inline-flex text-xs font-medium text-warning">
      {formatPence(pence)} unexplained
    </span>
  );
}

/** A payout has minus signs in every row, so they stay ink: red would say something is wrong. */
const money = (
  id: string,
  header: string,
  width: number,
  pick: (p: Payout) => number,
  sub?: (p: Payout) => ReactNode,
): DataColumn<Payout> => ({
  id,
  header,
  width,
  align: 'right',
  cell: (p) => (
    <>
      <span className={cn('num text-13 leading-[18px]', id === 'net' && 'font-medium')}>
        {formatPence(pick(p))}
      </span>
      {sub?.(p) && <Sub className="num">{sub(p)}</Sub>}
    </>
  ),
});

const COLUMNS: Array<DataColumn<Payout>> = [
  {
    id: 'ref',
    header: 'Payout',
    width: 192,
    cell: (p) => (
      <>
        <Link
          to="/finance/payouts/$payoutId"
          params={{ payoutId: p.id }}
          className="ref truncate text-13 leading-[18px] text-brand-600 hover:underline"
        >
          {p.payout_ref}
        </Link>
        <Sub className="num">{period(p)}</Sub>
      </>
    ),
  },
  {
    id: 'state',
    header: 'State',
    width: 136,
    cell: (p) => (
      <>
        <StatusLabel tone={PAYOUT_STATE[p.state].tone}>{PAYOUT_STATE[p.state].label}</StatusLabel>
        {p.paid_on && <Sub className="num pl-[22px]">{formatUkDate(p.paid_on)}</Sub>}
      </>
    ),
  },
  {
    id: 'account',
    header: 'Channel account',
    width: 'minmax(190px,1fr)',
    cell: (p) => (
      <>
        <AccountCell id={p.channel_account_id} />
        <Sub>
          <CompanyCell id={p.company_id} />
        </Sub>
      </>
    ),
  },
  money('sales', 'Sales', 112, (p) => p.gross_sales_pence),
  money('refunds', 'Refunds', 104, (p) => p.refunds_pence),
  money(
    'fees',
    'Fees',
    160,
    (p) => p.fees_pence,
    (p) => (p.fee_vat_pence === 0 ? null : `of which VAT ${formatPence(p.fee_vat_pence)}`),
  ),
  money('reserves', 'Reserves', 104, (p) => p.reserves_pence),
  money(
    'other',
    'Other',
    140,
    (p) => p.other_pence,
    (p) => (p.unexplained_pence === 0 ? null : <Unexplained pence={p.unexplained_pence} />),
  ),
  money('net', 'Paid out', 112, (p) => p.net_paid_pence),
];

export function PayoutsPage() {
  return (
    <FinanceShell>
      <SourceNotes />
      <PayoutList />
    </FinanceShell>
  );
}

function PayoutList() {
  const search = list.useSearch();
  const navigate = useNavigate({ from: '/finance/payouts' });
  const company = useCompanyFilter();
  const page = search.page ?? 1;
  const size: PageSize = search.size ?? 50;
  const set = (patch: PayoutsSearch) =>
    void navigate({
      search: (prev: PayoutsSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const { account } = useAccounts();
  const accountId = useAccountChoice(search.account);
  const query = {
    company_id: company,
    channel_account_id: accountId,
    from: search.from,
    to: search.to,
    page,
    limit: size,
  };
  const q = useFinance(['payouts', query], () => figuresApi.payouts(query));
  useFirstPageWhenEmpty(page, q.data, () => {
    set({});
  });
  const t = q.data?.totals;
  const filtered = !!accountId || !!search.from || !!search.to;
  return (
    <>
      <ListToolbar
        phoneChips={[
          ...(accountId
            ? [
                {
                  key: 'account',
                  label: account(accountId)?.name ?? 'One account',
                  onRemove: () => {
                    set({ account: undefined });
                  },
                },
              ]
            : []),
          ...dayChips(search, set),
        ]}
      >
        <AccountFilter
          value={search.account}
          onChange={(id) => {
            set({ account: id });
          }}
        />
        <DaysFilter from={search.from} to={search.to} onChange={set} />
      </ListToolbar>
      <DataTable
        label="Payouts"
        rows={q.data?.items ?? []}
        rowId={(p) => p.id}
        columns={COLUMNS}
        rowOffset={(page - 1) * size}
        totalRows={q.data?.total ?? 0}
        scrollKey={JSON.stringify(query)}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="Nothing in these dates"
              body="No payouts match these filters. One that is not paid yet has no date."
              action={{
                label: 'Clear filters',
                onClick: () => {
                  set({ account: undefined, from: undefined, to: undefined });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No payouts yet"
              body="Payouts appear by themselves once an Amazon or eBay account is read."
            />
          )
        }
        error={<LoadFailed what="Payouts" retry={() => void q.refetch()} />}
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="payouts"
        totals={
          t && (
            <Totals
              label="All matching"
              items={[
                ['Sales', t.gross_sales_pence],
                ['Refunds', t.refunds_pence],
                ['Fees', t.fees_pence],
                ...(t.unexplained_pence !== 0
                  ? [['Unexplained', t.unexplained_pence] as const]
                  : []),
                ['Paid out', t.net_paid_pence],
              ]}
            />
          )
        }
        onPage={(p) => {
          set({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          set({ size: s === 50 ? undefined : s });
        }}
      />
    </>
  );
}

const KINDS = [
  { id: 'all', label: 'All rows' },
  { id: 'sale', label: 'Sales' },
  { id: 'refund', label: 'Refunds' },
  { id: 'fee', label: 'Fees' },
  { id: 'reserve', label: 'Reserves' },
  { id: 'other', label: 'Other' },
] as const;

export function PayoutDetailPage() {
  const { payoutId } = one.useParams();
  const search = one.useSearch();
  const navigate = useNavigate({ from: '/finance/payouts/$payoutId' });
  const page = search.page ?? 1;
  const size: PageSize = search.size ?? 50;
  const set = (patch: PayoutSearch) =>
    void navigate({
      search: (prev: PayoutSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: true,
    });
  const query = { kind: search.kind, page, limit: size };
  const q = useFinance(['payout', payoutId, query], () => figuresApi.payout(payoutId, query));
  const d = q.data;
  return (
    <FinancePageShell>
      <BackLink to="/finance/payouts">Back to payouts</BackLink>
      {q.isError ? (
        <Card>
          <Missing error={q.error} what="payout" retry={() => void q.refetch()} />
        </Card>
      ) : !d ? (
        <Card>
          <LoadingRows rows={6} />
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <h2 className="ref text-lg font-semibold">{d.payout.payout_ref}</h2>
            <StatusLabel tone={PAYOUT_STATE[d.payout.state].tone}>
              {PAYOUT_STATE[d.payout.state].label}
              {d.payout.paid_on ? ` ${formatUkDate(d.payout.paid_on)}` : ''}
            </StatusLabel>
            <AccountCell id={d.payout.channel_account_id} />
            <CompanyCell id={d.payout.company_id} />
            <span className="num text-13 text-ink-muted">{period(d.payout)}</span>
          </div>
          <div className="grid items-start gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
            <Card title="How it adds up">
              <Statement
                label="How the payout adds up"
                columns={['Amount']}
                lines={[
                  { label: 'Sales', values: [d.payout.gross_sales_pence] },
                  { label: 'Refunds', values: [d.payout.refunds_pence] },
                  {
                    label: 'Fees',
                    values: [d.payout.fees_pence],
                    note: `of which VAT ${formatPence(d.payout.fee_vat_pence)}`,
                  },
                  { label: 'Reserves', values: [d.payout.reserves_pence] },
                  { label: 'Other', values: [d.payout.other_pence] },
                  ...(d.payout.unexplained_pence !== 0
                    ? [
                        {
                          label: <StatusLabel tone="warning">Unexplained</StatusLabel>,
                          values: [d.payout.unexplained_pence],
                          note: 'In the channel’s total, but in none of its rows',
                        },
                      ]
                    : []),
                  { label: 'Paid out', kind: 'total', values: [d.payout.net_paid_pence] },
                ]}
              />
              {d.payout.state === 'open' && (
                <p className="px-5 py-3 text-xs text-ink-muted">
                  The channel is still adding to this payout, so it changes.
                </p>
              )}
            </Card>
            <Card>
              <div className="px-5 py-3">
                <ViewTabs
                  label="Kinds of rows"
                  tabs={[...KINDS]}
                  value={search.kind ?? 'all'}
                  onChange={(k) => {
                    set({ kind: k === 'all' ? undefined : k });
                  }}
                />
              </div>
              {d.rows.items.length === 0 ? (
                <EmptyState title="No rows" body="This payout has no rows of this kind." />
              ) : (
                <SimpleTable
                  label="Payout rows"
                  head={[
                    { label: 'Date' },
                    { label: 'What' },
                    { label: 'Order' },
                    { label: 'Amount', align: 'right' },
                  ]}
                  className="border-t border-divider"
                >
                  {d.rows.items.map((r) => (
                    <Tr key={r.id} className="h-11">
                      <Td className="num whitespace-nowrap">{formatUkDate(r.posted_on)}</Td>
                      <Td>
                        {r.label}
                        {r.label !== PAYOUT_KIND[r.kind] && (
                          <span className="text-ink-muted"> · {PAYOUT_KIND[r.kind]}</span>
                        )}
                      </Td>
                      <Td>
                        {r.order ? (
                          <OrderLink order={r.order} />
                        ) : (
                          <span className="text-ink-faint" aria-label="Not for one order">
                            -
                          </span>
                        )}
                      </Td>
                      <Td align="right">{formatPence(r.amount_pence)}</Td>
                    </Tr>
                  ))}
                </SimpleTable>
              )}
              <div className="border-t border-divider px-5">
                <Pager
                  status={pagerStatus(q)}
                  page={page}
                  size={size}
                  total={d.rows.total}
                  totalCapped={d.rows.totalCapped}
                  noun="rows"
                  onPage={(p) => {
                    set({ page: p === 1 ? undefined : p });
                  }}
                  onSize={(s) => {
                    set({ size: s === 50 ? undefined : s });
                  }}
                />
              </div>
            </Card>
          </div>
        </>
      )}
    </FinancePageShell>
  );
}
