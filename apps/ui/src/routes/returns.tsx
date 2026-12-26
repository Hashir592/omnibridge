import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { ChevronLeft, TriangleAlert } from 'lucide-react';
import { useAppState } from '../app/session.tsx';
import { ordersApi, type ReturnRow } from '../auth/api.ts';
import { PageHeader } from '../components/Card.tsx';
import { ChannelMark } from '../components/badges.tsx';
import { ReturnToStock } from '../components/ReturnToStock.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { SignalLabel } from '../kit/Badge.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { EmptyCell, MoneyCell, Sub } from '../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../kit/table/Pager.tsx';
import { dayChips, FilterMenu, ListToolbar } from '../kit/table/Toolbar.tsx';
import { formatUkDate } from '../lib/dates.ts';
import { formatDateTime, formatPence } from '../lib/format.ts';
import type { PageSize } from '../lib/paging.ts';
import type { Channel } from '../app/types.ts';

export interface ReturnsSearch {
  channel?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/orders/returns');

/**
 * ORD-7: refunds from every channel and Amazon's returns, newest first. An Amazon return also has
 * its reason, status, A-to-z flag and the claim deadline, which is an Estimate. A refund's goods can
 * be put back in stock (INV-3).
 */
export function ReturnsPage() {
  return (
    <TabGate tab="orders">
      <Returns />
    </TabGate>
  );
}

/** Amazon's codes as words: "CR-UNWANTED_ITEM" reads "Unwanted item". Plain text stays as it is. */
export function amazonWords(text: string): string {
  if (!/^[A-Z0-9_-]+$/.test(text)) return text;
  const words = text
    .replace(/^(CR|AMZ-PG)-/, '')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .trim();
  return words === '' ? text : words.charAt(0).toUpperCase() + words.slice(1);
}

const columns: Array<DataColumn<ReturnRow>> = [
  {
    id: 'order',
    header: 'Order',
    width: 250,
    cell: (r) => (
      <>
        <Link
          to="/orders/$orderId"
          params={{ orderId: r.order_id }}
          className="ref truncate text-13 leading-[18px] font-medium text-ink hover:text-brand-600 hover:underline"
        >
          {r.order_ref}
        </Link>
        <Sub className="num">
          {r.kind === 'refund' ? 'Refund' : 'Amazon return'} · {formatDateTime(r.at)}
        </Sub>
      </>
    ),
  },
  {
    id: 'channel',
    header: 'Channel',
    width: 200,
    cell: (r) => (
      <span className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)] items-center gap-x-2">
        <ChannelMark channel={r.provider as Channel} />
        <span className="col-start-2 truncate text-xs leading-4 text-ink-muted">
          {r.channel_account_name ?? 'Another company’s account'}
        </span>
      </span>
    ),
  },
  {
    id: 'amount',
    header: 'Refunded',
    width: 116,
    align: 'right',
    // An Amazon return comes before its refund, or without one: nothing refunded yet is no £0.00.
    cell: (r) =>
      r.kind === 'amazon_return' && r.amount_pence === 0 ? (
        <EmptyCell label="Nothing refunded with this return" />
      ) : (
        <MoneyCell pence={r.amount_pence} strong sub={`VAT ${formatPence(r.vat_pence)}`} />
      ),
  },
  {
    id: 'stock',
    header: 'Back to stock',
    width: 128,
    // Amazon's own returns move no stock here, and goods it shipped go back to Amazon (INV-9).
    cell: (r) =>
      r.kind === 'refund' && !r.return_to_stock && !r.fba ? (
        <span className="[&_button]:min-h-10">
          <ReturnToStock orderId={r.order_id} refundId={r.id} orderRef={r.order_ref} />
        </span>
      ) : (
        <span className="text-13">{r.return_to_stock ? 'Yes' : 'No'}</span>
      ),
  },
  {
    id: 'return',
    header: 'Return reason',
    width: 200,
    cell: (r) =>
      r.kind === 'refund' ? (
        <EmptyCell label="Refund, no return" />
      ) : (
        <>
          <span className="truncate text-13 leading-[18px]">
            {r.reason === null ? 'No reason given' : amazonWords(r.reason)}
          </span>
          {r.a_to_z === true ? (
            <span className="flex min-w-0 items-center gap-1 text-xs leading-4">
              <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
              <span className="shrink-0 font-medium">A-to-z claim</span>
              {r.return_status !== null && (
                <span className="truncate text-ink-muted">· {amazonWords(r.return_status)}</span>
              )}
            </span>
          ) : (
            r.return_status !== null && <Sub>{amazonWords(r.return_status)}</Sub>
          )}
        </>
      ),
  },
  {
    id: 'claim',
    header: 'Answer by',
    width: 104,
    cell: (r) =>
      r.claim_deadline_estimate === null ? (
        <EmptyCell
          label={r.a_to_z === true ? 'Day not known: see Seller Central' : 'No A-to-z claim'}
        />
      ) : (
        <>
          <span className="num text-13 leading-[18px]">
            {formatUkDate(r.claim_deadline_estimate)}
          </span>
          <span className="flex">
            <SignalLabel
              signal="Estimate"
              title="The day to answer the A-to-z claim by, worked out by OmniBridge; check it in Seller Central"
            />
          </span>
        </>
      ),
  },
  {
    id: 'skus',
    header: 'SKUs',
    width: 'minmax(120px,1fr)',
    cell: (r) =>
      r.skus.length === 0 ? (
        <EmptyCell label="No SKU" />
      ) : (
        <span className="ref truncate text-13">{r.skus.join(', ')}</span>
      ),
  },
];

function Returns() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/orders/returns' });
  const { session, persona, companyId } = useAppState();
  const setSearch = (patch: Partial<ReturnsSearch>) =>
    void navigate({
      search: (prev: ReturnsSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const filter = {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: search.channel,
    from: search.from,
    to: search.to,
  };
  const query = useQuery({
    queryKey: ['returns', filter, persona, page, size],
    queryFn: () => ordersApi.returns({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;

  return (
    <div className="flex h-full flex-col px-4 py-2 lg:px-6">
      <Link
        to="/orders"
        className="-ml-1 inline-flex h-8 w-fit items-center gap-1 rounded-ctl px-1 text-13 text-ink-muted hover:text-ink"
      >
        <ChevronLeft className="size-4" aria-hidden /> Back to orders
      </Link>
      <PageHeader
        title="Returns and refunds"
        sub="Refunds from every channel and Amazon returns, newest first."
      />
      <ListToolbar
        phoneChips={[
          ...(search.channel
            ? [
                {
                  key: 'channel',
                  label:
                    session?.channelAccounts.find((a) => a.id === search.channel)?.name ??
                    'One channel',
                  onRemove: () => {
                    setSearch({ channel: undefined });
                  },
                },
              ]
            : []),
          ...dayChips(search, setSearch),
        ]}
      >
        <FilterMenu
          label="Channel"
          options={(session?.channelAccounts ?? []).map((a) => ({ value: a.id, label: a.name }))}
          value={search.channel ? [search.channel] : []}
          onChange={(v) => {
            setSearch({ channel: v.find((x) => x !== search.channel) });
          }}
        />
        <span className="flex items-center gap-2 text-13 text-ink-muted max-md:flex-wrap">
          From
          <DatePicker
            className="w-36"
            value={search.from ?? null}
            {...(search.to ? { max: search.to } : {})}
            onChange={(v) => {
              setSearch({ from: v ?? undefined });
            }}
          />
          to
          <DatePicker
            className="w-36"
            value={search.to ?? null}
            {...(search.from ? { min: search.from } : {})}
            onChange={(v) => {
              setSearch({ to: v ?? undefined });
            }}
          />
        </span>
      </ListToolbar>
      <DataTable
        label="Returns and refunds"
        rows={rows}
        rowId={(r) => r.id}
        columns={columns}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([filter, page, size])}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          <EmptyState
            title="No returns or refunds in this range"
            body="They appear here as each channel reports them."
          />
        }
        error={
          <ErrorState
            title="Returns could not load"
            body="The server did not answer. Try again in a few minutes."
            action={{ label: 'Try again', onClick: () => void query.refetch() }}
          />
        }
      />
      <Pager
        status={pagerStatus(query)}
        page={page}
        size={size}
        total={total}
        noun="returns and refunds"
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />
    </div>
  );
}
