import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { useAppState } from '../app/session.tsx';
import { ordersApi, type ReturnRow } from '../auth/api.ts';
import { PageHeader } from '../components/Card.tsx';
import { ChannelMark } from '../components/badges.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { DateCell, EmptyCell, MoneyCell, Sub } from '../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../kit/table/DataTable.tsx';
import { Pager } from '../kit/table/Pager.tsx';
import { FilterMenu, ListToolbar } from '../kit/table/Toolbar.tsx';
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
 * ORD-7: refunds from every channel, newest first, read-only. Amazon's returns report rows
 * (reason, status, A-to-z and the claim deadline estimate) join when the Amazon module lands.
 */
export function ReturnsPage() {
  return (
    <TabGate tab="orders">
      <Returns />
    </TabGate>
  );
}

const columns: Array<DataColumn<ReturnRow>> = [
  {
    id: 'order',
    header: 'Order',
    width: 200,
    cell: (r) => (
      <>
        <Link
          to="/orders/$orderId"
          params={{ orderId: r.order_id }}
          className="ref truncate text-13 leading-[18px] font-medium text-ink hover:text-brand-600 hover:underline"
        >
          {r.order_ref}
        </Link>
        <Sub>{r.kind === 'refund' ? 'Refund' : 'Amazon return'}</Sub>
      </>
    ),
  },
  {
    id: 'channel',
    header: 'Channel',
    width: 190,
    cell: (r) => (
      <span className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)] items-center gap-x-2">
        <ChannelMark channel={r.provider as Channel} />
        <span className="truncate text-13 text-ink-muted">
          {r.channel_account_name ?? 'Another company’s account'}
        </span>
      </span>
    ),
  },
  { id: 'at', header: 'Date', width: 120, cell: (r) => <DateCell iso={r.at} /> },
  {
    id: 'skus',
    header: 'SKUs',
    width: 'minmax(140px,1fr)',
    cell: (r) =>
      r.skus.length === 0 ? (
        <EmptyCell label="No SKU" />
      ) : (
        <span className="ref truncate text-13">{r.skus.join(', ')}</span>
      ),
  },
  {
    id: 'amount',
    header: 'Refunded',
    width: 96,
    align: 'right',
    cell: (r) => <MoneyCell pence={r.amount_pence} strong />,
  },
  {
    id: 'vat',
    header: 'VAT given back',
    width: 112,
    align: 'right',
    cell: (r) => <MoneyCell pence={r.vat_pence} />,
  },
  {
    id: 'stock',
    header: 'Back to stock',
    width: 108,
    cell: (r) => <span className="text-13">{r.return_to_stock ? 'Yes' : 'No'}</span>,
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
        sub="Refunds from every channel, newest first. Amazon returns join when the Amazon connection is live."
      />
      <ListToolbar>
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
            title="No refunds in this range"
            body="Refunds appear here as each channel reports them."
          />
        }
        error={
          <ErrorState
            title="Returns could not load"
            body="The server did not answer. Try again; if it keeps failing, check Status."
            action={{ label: 'Try again', onClick: () => void query.refetch() }}
          />
        }
      />
      <Pager
        page={page}
        size={size}
        total={total}
        noun="refunds"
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
