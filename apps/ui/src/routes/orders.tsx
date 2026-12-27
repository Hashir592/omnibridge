import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Tooltip } from '@base-ui/react/tooltip';
import { Download, OctagonAlert, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { rememberOrdersSearch } from '../app/lastSearch.ts';
import { useAppState } from '../app/session.tsx';
import {
  ordersApi,
  saveFile,
  type BuyerSearch,
  type OrderFlag,
  type OrderRow,
  type OrderStatus,
} from '../auth/api.ts';
import {
  CHANNEL,
  ChannelMark,
  CompanyBadge,
  FLAG,
  FlagMark,
  STATUS,
  StatusChip,
} from '../components/badges.tsx';
import {
  GROUP_TONE,
  GroupChip,
  GroupNotes,
  GroupPosition,
  GroupRail,
  NotSameBuyerDialog,
  type RowGroup,
} from '../components/sameBuyer.tsx';
import { PageHeader } from '../components/Card.tsx';
import { CompanyRequired } from '../components/CompanyRequired.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { useToast } from '../kit/Toast.tsx';
import { EmptyCell, MoneyCell, Sub } from '../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../kit/table/Pager.tsx';
import {
  BulkAction,
  BulkBar,
  ColumnPicker,
  FilterChips,
  FilterMenu,
  dayChips,
  ListToolbar,
  SearchBox,
  ViewTabs,
  type Chip,
} from '../kit/table/Toolbar.tsx';
import { cn } from '../lib/cn.ts';
import { todayLondon } from '../lib/dates.ts';
import { daysFromToday, formatDate, formatInt, formatTime, overdueText } from '../lib/format.ts';
import type { PageSize } from '../lib/paging.ts';
import type { Channel, Company } from '../app/types.ts';
import {
  TRACKING_STATE,
  buyerSearch,
  orderFilter,
  withRowGroups,
  type OrderListRow,
} from './orders-rules.ts';

export interface OrdersSearch {
  view?: 'all' | 'awaiting' | 'overdue' | 'today' | 'attention' | undefined;
  /** Order ref or SKU prefix (ORD-2). Buyer details never go in the URL. */
  q?: string | undefined;
  /** One channel account id. */
  channel?: string | undefined;
  /** Every account of one channel: Home's "View all" (HOME-3). */
  provider?: Channel | undefined;
  status?: OrderStatus | undefined;
  flag?: OrderFlag | undefined;
  /** Placed between these London days, inclusive (DD/MM/YYYY on screen, YYYY-MM-DD here). */
  from?: string | undefined;
  to?: string | undefined;
  /** C1 "View all": orders placed today (London day). */
  placed?: 'today' | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/orders');

/** The same-buyer rail at the row's left edge (C3); module scope keeps it stable for the table. */
const groupAccent = (o: OrderListRow) => (o.rowGroup ? <GroupRail group={o.rowGroup} /> : null);
const groupTone = (o: OrderListRow) => (o.rowGroup ? GROUP_TONE : undefined);

interface GroupActions {
  notSame: (group: RowGroup) => void;
  open: (orderId: string) => void;
}

function orderColumns(
  company: (id: string) => Company | undefined,
  groups: GroupActions,
): Array<DataColumn<OrderListRow>> {
  return [
    {
      id: 'order',
      header: 'Order',
      width: 212,
      cell: (o) => (
        <span
          className={cn(
            'min-w-0 flex-col gap-1',
            o.rowGroup?.index === 0
              ? 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 max-sm:grid-cols-1 max-sm:gap-y-px'
              : 'flex',
          )}
        >
          <span
            className={cn(
              'flex min-w-0 flex-col gap-1',
              o.rowGroup?.index === 0 &&
                'max-sm:flex-row max-sm:items-center sm:pointer-fine:contents',
            )}
          >
            <Link
              to="/orders/$orderId"
              params={{ orderId: o.id }}
              className={cn(
                'ref truncate text-13 leading-[18px] font-medium text-ink hover:text-brand-600 hover:underline',
                o.rowGroup?.index === 0 &&
                  'max-sm:leading-[14px] max-sm:flex-1 sm:pointer-fine:col-span-2',
              )}
            >
              {o.order_ref}
            </Link>
            <span className="flex min-w-0 items-center gap-2 max-sm:gap-1">
              <time
                dateTime={o.placed_at}
                title={dayLabel(o.placed_at) + ', ' + formatTime(o.placed_at)}
                className="num flex min-w-0 gap-1 text-xs leading-4 text-ink-muted max-sm:leading-[14px]"
              >
                <span className={cn('truncate', o.rowGroup && 'max-sm:hidden')}>
                  {dayLabel(o.placed_at)},
                </span>
                <span className="shrink-0">{formatTime(o.placed_at)}</span>
              </time>
              {o.rowGroup && o.rowGroup.index > 0 && <GroupPosition group={o.rowGroup} />}
            </span>
          </span>
          {o.rowGroup?.index === 0 && (
            <GroupChip
              group={o.rowGroup}
              showLabel="Open the group"
              onShowGroup={() => {
                groups.open(o.id);
              }}
              onNotSame={() => {
                if (o.rowGroup) groups.notSame(o.rowGroup);
              }}
            />
          )}
        </span>
      ),
    },
    { id: 'sku', header: 'SKU', width: 160, optional: true, cell: (o) => <SkuCell o={o} /> },
    {
      id: 'channel',
      header: 'Channel',
      width: 'minmax(150px,190px)',
      cell: (o) => {
        const c = company(o.company_id);
        return (
          <span className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
            <ChannelMark channel={o.provider as Channel} />
            {o.channel_account_name === null ? (
              <span className="truncate text-xs text-ink-muted">Another company’s account</span>
            ) : (
              c && <CompanyBadge company={c} />
            )}
          </span>
        );
      },
    },
    { id: 'status', header: 'Status', width: 136, cell: (o) => <StatusChip status={o.status} /> },
    {
      id: 'shipBy',
      header: 'Ship by',
      width: 'minmax(132px,160px)',
      cell: (o) => <ShipBy o={o} />,
    },
    {
      id: 'total',
      header: 'Total',
      width: 84,
      align: 'right',
      cell: (o) => <MoneyCell pence={o.total_gross_pence} strong />,
    },
    {
      id: 'items',
      header: 'Items',
      width: 52,
      align: 'right',
      optional: true,
      cell: (o) => <span className="num text-13">{o.item_count}</span>,
    },
    { id: 'shipTo', header: 'Ship to', width: 116, optional: true, cell: (o) => <ShipTo o={o} /> },
    {
      id: 'shipping',
      header: 'Shipping',
      width: 140,
      optional: true,
      cell: (o) => <Shipping o={o} />,
    },
    {
      id: 'flags',
      header: 'Flags',
      width: 'minmax(136px,1fr)',
      optional: true,
      cell: (o) =>
        o.rowGroup?.index === 0 && o.rowGroup.hidden > 0 ? (
          <GroupNotes
            group={o.rowGroup}
            onShowGroup={() => {
              groups.open(o.id);
            }}
          />
        ) : o.flags.length === 0 ? (
          <EmptyCell label="No flags" />
        ) : (
          <span className="flex max-h-[18px] min-w-0 flex-wrap gap-x-2.5 overflow-hidden">
            {o.flags.map((x) => (
              <FlagMark key={x} flag={x} />
            ))}
          </span>
        ),
    },
  ];
}

/** Tablet (NFR-8): the columns a packer needs first. */
const isTablet = () => typeof window !== 'undefined' && window.innerWidth < 1024;

const VIEWS: Array<{ id: NonNullable<OrdersSearch['view']>; label: string }> = [
  { id: 'all', label: 'All orders' },
  { id: 'awaiting', label: 'Awaiting dispatch' },
  { id: 'today', label: 'Due today' },
  { id: 'overdue', label: 'Past ship-by' },
  { id: 'attention', label: 'Needs attention' },
];

const emptyOrders = {
  all: {
    title: 'No orders yet',
    body: 'Orders from your connected sales channels will appear here.',
  },
  awaiting: {
    title: 'No orders awaiting dispatch',
    body: 'Orders ready to pack and send will appear here.',
  },
  today: { title: 'No orders due today', body: 'Orders that need to ship today will appear here.' },
  overdue: {
    title: 'No overdue orders',
    body: 'Orders still awaiting dispatch after their ship-by date will appear here.',
  },
  attention: { title: 'No orders need attention', body: 'Orders with a warning will appear here.' },
};

export function OrdersPage() {
  return (
    <TabGate tab="orders">
      <CompanyRequired title="Orders">
        <Orders />
      </CompanyRequired>
    </TabGate>
  );
}

function Orders() {
  const search = route.useSearch();
  useEffect(() => {
    rememberOrdersSearch(search);
  }, [search]);
  const navigate = useNavigate({ from: '/orders' });
  const toast = useToast();
  const { session, persona, companyId, company } = useAppState();
  const [hidden, setHidden] = useState<Set<string>>(
    // Items and Shipping start in the Columns menu: the SKU column shows "+N", and the Flags
    // column needs room for same-buyer group notes (C2, C3).
    () => new Set(isTablet() ? ['items', 'shipTo', 'shipping', 'sku'] : ['items', 'shipping']),
  );
  const [qDraft, setQDraft] = useState(search.q ?? '');
  // Buyer name or postcode: component state only, never the URL or browser storage (ORD-2).
  const [buyerDraft, setBuyerDraft] = useState('');
  const [buyer, setBuyer] = useState<BuyerSearch | null>(null);
  // Counts buyer searches, so each new one is a new query without its values in the cache key.
  const [buyerSeq, setBuyerSeq] = useState(0);
  const [notSame, setNotSame] = useState<RowGroup | null>(null);
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const canShip = !!session?.tabs.includes('shipping');

  // Any filter change goes back to page 1; paging itself passes `page` explicitly.
  const setSearch = (patch: Partial<OrdersSearch>) =>
    void navigate({
      search: (prev: OrdersSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });

  // Debounce both search boxes.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((search.q ?? '') !== qDraft) setSearch({ q: qDraft || undefined });
      const b = buyerSearch(buyerDraft);
      if (JSON.stringify(b) !== JSON.stringify(buyer)) {
        setBuyer(b);
        setBuyerSeq((n) => n + 1);
        if (search.page) setSearch({});
      }
    }, 250);
    return () => {
      clearTimeout(t);
    };
  }, [qDraft, buyerDraft]);

  const columns = useMemo(
    () =>
      orderColumns(company, {
        notSame: setNotSame,
        open: (orderId) => void navigate({ to: '/orders/$orderId', params: { orderId } }),
      }),
    [company, navigate],
  );

  const view = search.view ?? 'all';
  const filter = orderFilter(search, companyId);
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const scrollKey = JSON.stringify([filter, persona, page, size, buyer !== null]);

  const query = useQuery({
    // A buyer search is in the key only as a sequence number: its values never sit in the cache key.
    queryKey: ['orders', filter, persona, page, size, buyer ? buyerSeq : 0],
    queryFn: () =>
      buyer
        ? ordersApi.search({ ...filter, page, limit: size }, buyer)
        : ordersApi.list({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
    // Buyer results hold masked values only, but are still dropped as soon as they go off screen.
    gcTime: buyer ? 0 : 5 * 60_000,
  });

  const rows = useMemo(() => withRowGroups(query.data?.items ?? []), [query.data]);

  // ADR-096 (3): one count per view, asked again only when the shared filters change. A buyer
  // search has no counts: the tabs then show none.
  const shared = {
    company_id: filter.company_id,
    channel_account_id: filter.channel_account_id,
    provider: filter.provider,
    from: filter.from,
    to: filter.to,
    q: filter.q,
  };
  const counts = useQuery({
    queryKey: ['orders', 'counts', shared, persona],
    queryFn: () => ordersApi.viewCounts(shared),
    placeholderData: keepPreviousData,
    enabled: !!session && !buyer,
    staleTime: 60_000,
  });

  // Ticks belong to the page on screen, so the bulk counts always match the rows shown.
  useEffect(() => {
    setSelected(new Set());
  }, [scrollKey]);
  const labelable = rows.filter((r) => selected.has(r.id) && r.status === 'awaiting_dispatch');
  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / size));

  // A page past the end (an old link, or fewer orders after switching company) goes to the last page.
  useEffect(() => {
    if (query.data && page > pageCount)
      setSearch({ page: pageCount === 1 ? undefined : pageCount });
  }, [query.data, page, pageCount]);

  const accountName = (id: string) =>
    session?.channelAccounts.find((x) => x.id === id)?.name ?? 'Another company’s account';
  const chips: Chip[] = [];
  const chip = (key: string, label: string, patch: Partial<OrdersSearch>) => {
    chips.push({
      key,
      label,
      onRemove: () => {
        setSearch(patch);
      },
    });
  };
  if (search.channel)
    chip('channel', `Channel: ${accountName(search.channel)}`, { channel: undefined });
  if (search.provider)
    chip('provider', `Channel: ${CHANNEL[search.provider].label}`, { provider: undefined });
  if (search.status && view === 'all')
    chip('status', `Status: ${STATUS[search.status].label}`, { status: undefined });
  if (search.flag) chip('flag', `Flag: ${FLAG[search.flag].label}`, { flag: undefined });
  if (search.placed) chip('placed', 'Placed: Today', { placed: undefined });
  if (search.q)
    chips.push({
      key: 'q',
      label: `Search: ${search.q}`,
      onRemove: () => {
        setQDraft('');
      },
    });
  if (buyer)
    chips.push({
      key: 'buyer',
      label: 'Buyer search',
      onRemove: () => {
        setBuyerDraft('');
      },
    });

  const clearAll = () => {
    setQDraft('');
    setBuyerDraft('');
    void navigate({ search: { view: search.view, size: search.size }, replace: true });
  };

  const exportCsv = async () => {
    setExporting(true);
    const r = await ordersApi.exportCsv(filter);
    setExporting(false);
    if (!r.ok || !(r.body instanceof Blob)) {
      toast({ title: 'The export could not be made. Try again.', tone: 'error' });
      return;
    }
    saveFile(r.body, `orders-${todayLondon()}.csv`);
  };

  return (
    <div className="flex h-full flex-col px-4 py-2 lg:px-6">
      <PageHeader
        title="Orders"
        views={
          <ViewTabs
            label="Order views"
            value={view}
            onChange={(v) => {
              setSearch({ view: v === 'all' ? undefined : v, status: undefined });
            }}
            tabs={VIEWS.map((v) => {
              const c = buyer ? undefined : counts.data?.[v.id];
              return c ? { ...v, alarm: v.id === 'overdue' || v.id === 'attention', count: c } : v;
            })}
          />
        }
        actions={
          <>
            <Link
              to="/orders/returns"
              className="flex h-9 items-center gap-1.5 rounded-ctl border border-border bg-card px-3.5 text-13 font-medium shadow-card hover:bg-hover"
            >
              <RotateCcw className="size-4 text-ink-muted" aria-hidden />
              Returns and refunds
            </Link>
            <button
              onClick={() => void exportCsv()}
              disabled={exporting || buyer !== null}
              aria-busy={exporting}
              className="flex h-9 items-center gap-1.5 rounded-ctl border border-border bg-card px-3.5 text-13 font-medium shadow-card hover:bg-hover disabled:opacity-60"
              title={
                buyer
                  ? 'Clear the buyer search to export: the CSV has no customer details to search by'
                  : 'The CSV never includes customer details'
              }
            >
              <Download className="size-4 text-ink-muted" aria-hidden />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </>
        }
      />

      <ListToolbar
        filterCount={chips.length}
        phoneChips={dayChips(search, setSearch)}
        bulk={
          canShip &&
          selected.size > 0 && (
            <BulkBar
              count={selected.size}
              pageRows={rows.length}
              onSelectPage={() => {
                setSelected(new Set(rows.map((r) => r.id)));
              }}
              onClear={() => {
                setSelected(new Set());
              }}
              note={
                labelable.length < selected.size &&
                `${formatInt(selected.size - labelable.length)} not awaiting dispatch will be left out`
              }
            >
              <BulkAction
                primary
                disabled={labelable.length === 0}
                onClick={() => {
                  void navigate({
                    to: '/shipping',
                    search: { orders: labelable.map((r) => r.id).join(',') },
                  });
                }}
              >
                Create labels{labelable.length > 0 ? ` (${formatInt(labelable.length)})` : ''}
              </BulkAction>
            </BulkBar>
          )
        }
      >
        <SearchBox
          label="Search by order ref or SKU"
          placeholder="Order ref or SKU"
          value={qDraft}
          onChange={setQDraft}
        />
        <SearchBox
          label="Search by buyer name or postcode"
          placeholder="Buyer or postcode"
          maxLength={100}
          value={buyerDraft}
          onChange={setBuyerDraft}
        />
        <FilterMenu
          label="Channel"
          options={(session?.channelAccounts ?? []).map((a) => ({ value: a.id, label: a.name }))}
          value={search.channel ? [search.channel] : []}
          onChange={(v) => {
            // One account is narrower than its whole channel, so it takes that filter's place.
            setSearch({ channel: v.find((x) => x !== search.channel), provider: undefined });
          }}
        />
        {view === 'all' && (
          <FilterMenu
            label="Status"
            options={Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))}
            value={search.status ? [search.status] : []}
            onChange={(v) => {
              setSearch({ status: v.find((x) => x !== search.status) as OrderStatus | undefined });
            }}
          />
        )}
        <FilterMenu
          label="Flag"
          options={Object.entries(FLAG).map(([value, f]) => ({ value, label: f.label }))}
          value={search.flag ? [search.flag] : []}
          onChange={(v) => {
            setSearch({ flag: v.find((x) => x !== search.flag) as OrderFlag | undefined });
          }}
        />
        {!search.placed && (
          <span className="flex items-center gap-2 text-13 text-ink-muted max-md:flex-wrap">
            Placed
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
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <ColumnPicker columns={columns} hidden={hidden} onChange={setHidden} />
        </div>
      </ListToolbar>

      <FilterChips chips={chips} onClearAll={clearAll} />

      <DataTable
        label="Orders"
        rows={rows}
        rowId={(o) => o.id}
        columns={columns}
        rowAccent={groupAccent}
        rowTone={groupTone}
        hidden={hidden}
        {...(canShip
          ? {
              selected,
              onSelectedChange: setSelected,
              rowLabel: (o: OrderListRow) => `Select order ${o.order_ref}`,
            }
          : {})}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={scrollKey}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          !chips.length && !search.from && !search.to ? (
            <EmptyState {...emptyOrders[view]} />
          ) : (
            <EmptyState
              title={buyer ? 'No orders for this buyer' : 'No orders match these filters'}
              body={
                buyer
                  ? 'Buyer search finds only orders whose customer details are still held.'
                  : 'Remove a filter or switch to Combined to see more orders.'
              }
              action={{ label: 'Clear filters', onClick: clearAll }}
            />
          )
        }
        error={
          <ErrorState
            title="Orders could not load"
            body="The server did not answer. Try again in a few minutes."
            action={{ label: 'Try again', onClick: () => void query.refetch() }}
          />
        }
      />

      {notSame && (
        <NotSameBuyerDialog
          group={notSame}
          onOpenChange={(o) => {
            if (!o) setNotSame(null);
          }}
        />
      )}

      <Pager
        status={pagerStatus(query)}
        page={page}
        size={size}
        total={total}
        noun="orders"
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

/** C2: the first line's SKU, and "+N" with a tooltip listing every SKU. */
function SkuCell({ o }: { o: OrderRow }) {
  if (!o.first_sku) return <EmptyCell label="No items" />;
  const all = [o.first_sku, ...o.more_skus];
  return (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="ref truncate text-13 leading-[18px]">{o.first_sku}</span>
        {o.more_skus.length > 0 && (
          <Tooltip.Root>
            <Tooltip.Trigger
              aria-label={`All SKUs: ${all.join(', ')}`}
              className="num shrink-0 rounded-full bg-[#e2e5ea] px-1.5 text-[11px] leading-4 font-medium text-ink-muted hover:bg-[#d6dae0]"
            >
              +{o.more_skus.length}
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Positioner sideOffset={6} className="z-50">
                <Tooltip.Popup className="rounded-ctl border border-border bg-card px-3 py-2 text-xs shadow-pop">
                  <ul className="flex flex-col gap-1">
                    {all.map((sku, i) => (
                      <li key={`${sku}-${String(i)}`} className="ref">
                        {sku}
                      </li>
                    ))}
                  </ul>
                </Tooltip.Popup>
              </Tooltip.Positioner>
            </Tooltip.Portal>
          </Tooltip.Root>
        )}
      </span>
      <Sub className="num">
        {o.item_count} item{o.item_count === 1 ? '' : 's'}
      </Sub>
    </>
  );
}

/** Keep the time visible when the day needs to be shortened. */
function dayLabel(iso: string): string {
  const d = daysFromToday(iso);
  return d === 0 ? 'Today' : d === -1 ? 'Yesterday' : formatDate(iso);
}

function ShipBy({ o }: { o: OrderRow }) {
  if (!o.ship_by) return <EmptyCell label="No ship-by date" />;
  const date = formatDate(o.ship_by);
  if (o.status !== 'awaiting_dispatch')
    return <span className="num text-13 text-ink-muted">{date}</span>;
  const d = daysFromToday(o.ship_by);
  if (Date.parse(o.ship_by) < Date.now()) {
    return (
      <>
        <span className="flex items-center gap-1 text-13 leading-[18px] font-medium whitespace-nowrap text-danger">
          <OctagonAlert className="size-3.5 shrink-0" aria-hidden />
          {overdueText(o.ship_by)}
        </span>
        <Sub className="num">was due {date}</Sub>
      </>
    );
  }
  const time = formatTime(o.ship_by);
  const label = d === 0 ? `Today, ${time}` : d === 1 ? `Tomorrow, ${time}` : `In ${String(d)} days`;
  return (
    <>
      <span
        className={cn(
          'num text-13 leading-[18px] whitespace-nowrap text-ink',
          d === 0 && 'font-medium',
        )}
      >
        {label}
      </span>
      <Sub className="num">{d <= 1 ? date : `${date}, ${time}`}</Sub>
    </>
  );
}

/** ORD-5: masked name and postcode only; never the full record in a list. */
function ShipTo({ o }: { o: OrderRow }) {
  if (o.customer_state === 'deleted')
    return <span className="text-xs text-ink-muted">Details deleted</span>;
  if (!o.buyer) return <EmptyCell label="No customer details held" />;
  return (
    <>
      <span className="truncate text-13 leading-[18px]">{o.buyer.name ?? '-'}</span>
      <Sub className="num">{o.buyer.postcode ?? ''}</Sub>
    </>
  );
}

function Shipping({ o }: { o: OrderRow }) {
  if (!o.shipping_status) return <span className="text-13 text-ink-muted">No label yet</span>;
  return (
    <>
      <span className="truncate text-13 leading-[18px]">{o.shipping_status}</span>
      {o.tracking_state && (
        <Sub className={o.tracking_state === 'failed' ? 'font-medium text-danger' : undefined}>
          {TRACKING_STATE[o.tracking_state]}
        </Sub>
      )}
    </>
  );
}
