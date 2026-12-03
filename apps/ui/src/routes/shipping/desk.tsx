import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Eye, OctagonAlert, Tag, Truck, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  ordersApi,
  shippingApi,
  type CarrierAccount,
  type DeskRow,
  type LabelBatch,
  type LabelOrderRequest,
  type OrderCustomer,
} from '../../auth/api.ts';
import { NumberField, parseKg, parseParcels } from '../../components/NumberField.tsx';
import { ChannelMark, FLAG } from '../../components/badges.tsx';
import {
  GROUP_TONE,
  GroupChip,
  GroupPosition,
  GroupRail,
  NotSameBuyerDialog,
  type RowGroup,
} from '../../components/sameBuyer.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { Button } from '../../kit/Button.tsx';
import { cn } from '../../lib/cn.ts';
import {
  daysFromToday,
  formatDate,
  formatInt,
  formatPence,
  formatTime,
  overdueText,
} from '../../lib/format.ts';
import type { Channel } from '../../mocks/types.ts';
import { withRowGroups } from '../orders-rules.ts';
import { Panel, Results, ShippingNav, useShippingBasics } from './parts.tsx';
import {
  LABEL_FORMAT,
  choiceKey,
  isSuggested,
  kg,
  parseChoice,
  serviceOptions,
  splitParcels,
  startingChoice,
  type DeskDue,
} from './rules.ts';
import { ShipTogetherDialog } from './shipTogether.tsx';

export interface ShippingSearch {
  due?: DeskDue | undefined;
  /** One channel account id. */
  channel?: string | undefined;
  /** Order ids ticked on the order list ("Create labels"), ticked again here. Ids only. */
  orders?: string | undefined;
  page?: number | undefined;
}

const route = getRouteApi('/shipping');
const MAX_BATCH = 200; // SHP-2
const PAGE = 100;

type Row = DeskRow & { rowGroup: RowGroup | null };

/** Shipping desk (SHP-1 queue, SHP-2 labels, SHP-3 rules, SHP-9 Ship together). Desktop and tablet. */
export function ShippingPage() {
  return (
    <TabGate tab="shipping">
      <Desk />
    </TabGate>
  );
}

function Desk() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/shipping' });
  const { session, persona, companyId } = useAppState();
  const { carriers, settings } = useShippingBasics();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<LabelBatch | null>(null);
  const [shipGroup, setShipGroup] = useState<string | null>(null);
  const [notSame, setNotSame] = useState<RowGroup | null>(null);
  const page = search.page ?? 1;

  const filter = {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: search.channel,
    ship_by: search.due,
  };
  const query = useQuery({
    queryKey: ['shipping', 'desk', filter, persona, page],
    queryFn: () => shippingApi.desk({ ...filter, page, limit: PAGE }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  const rows: Row[] = useMemo(() => withRowGroups(query.data?.items ?? []), [query.data]);
  const total = query.data?.total ?? 0;

  // Orders ticked on the order list come back ticked here, once the page holding them loads.
  const [taken, setTaken] = useState(false);
  const [missing, setMissing] = useState(0);
  useEffect(() => {
    if (taken || !search.orders || !query.data) return;
    const wanted = new Set(search.orders.split(','));
    const found = rows.filter((r) => wanted.has(r.order_id)).map((r) => r.order_id);
    setSelected(new Set(found));
    setMissing(wanted.size - found.length);
    setTaken(true);
  }, [taken, search.orders, query.data, rows]);

  useEffect(() => {
    if (taken) setSelected(new Set());
  }, [persona, companyId]);

  const setSearch = (patch: Partial<ShippingSearch>) =>
    void navigate({
      search: (prev: ShippingSearch) => ({ ...prev, page: undefined, orders: undefined, ...patch }),
      replace: true,
    });

  const selectedRows = rows.filter((o) => selected.has(o.order_id));
  const toPanel = () => {
    if (window.innerWidth < 1024)
      requestAnimationFrame(() => document.getElementById('label-panel')?.scrollIntoView());
  };
  const allShownSelected = rows.length > 0 && rows.every((o) => selected.has(o.order_id));
  const format = settings.data ? LABEL_FORMAT[settings.data.label_format] : null;
  const accounts = (session?.channelAccounts ?? []).filter(
    (a) => a.channel !== 'website' || session?.modules.website_connector,
  );
  const groupMembers = (id: string) => rows.filter((r) => r.group?.id === id);
  const due = (d: DeskDue | undefined, label: string, alarm?: boolean) => (
    <Pill
      active={search.due === d}
      alarm={alarm}
      count={search.due === d && query.data && !query.data.totalCapped ? total : undefined}
      onClick={() => {
        setSearch({ due: d });
      }}
    >
      {label}
    </Pill>
  );

  return (
    <div className="h-full overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-col px-4 pt-3 pb-4 lg:h-full lg:px-6">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-1">
          <div>
            <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">
              Shipping desk
            </h1>
            <p className="num mt-0.5 text-13 text-ink-muted">
              {query.data
                ? `${formatInt(total)}${query.data.totalCapped ? '+' : ''} ${
                    search.due === 'overdue'
                      ? 'past ship-by'
                      : search.due === 'today'
                        ? 'due today'
                        : search.due === 'tomorrow'
                          ? 'due tomorrow'
                          : 'to dispatch'
                  }`
                : ' '}
            </p>
          </div>
          {format && <p className="ml-auto text-xs text-ink-muted">Label format: {format}</p>}
        </div>
        <div className="mt-2">
          <ShippingNav />
        </div>

        <div className="mt-4 grid gap-5 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_448px]">
          <section
            aria-label="Dispatch queue"
            className="flex min-h-0 flex-col rounded-card border border-border bg-card shadow-card"
          >
            <div className="flex flex-wrap items-center gap-2 border-b border-divider px-4 py-3">
              {due(undefined, 'All')}
              {due('overdue', 'Past ship-by', true)}
              {due('today', 'Today')}
              {due('tomorrow', 'Tomorrow')}
              <label className="ml-auto flex items-center gap-2 text-13 text-ink-muted">
                <span className="sr-only sm:not-sr-only">Channel</span>
                <select
                  value={search.channel ?? ''}
                  onChange={(e) => {
                    setSearch({ channel: e.target.value || undefined });
                  }}
                  className="h-8 max-w-48 rounded-ctl border border-border bg-card pr-7 pl-2.5 text-13 text-ink"
                >
                  <option value="">All channels</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex h-10 shrink-0 items-center gap-3 border-b border-divider bg-rail px-4 text-xs font-medium text-ink-muted">
              <input
                type="checkbox"
                className="size-4"
                aria-label="Select all orders shown"
                checked={allShownSelected}
                onChange={() => {
                  setSelected(
                    allShownSelected
                      ? new Set()
                      : new Set(rows.slice(0, MAX_BATCH).map((o) => o.order_id)),
                  );
                }}
              />
              <span>Order</span>
              <span className="ml-auto">Ship by</span>
            </div>

            {missing > 0 && (
              <p className="border-b border-divider px-4 py-2 text-13 text-ink-muted">
                {formatInt(missing)} of the orders ticked on the order list{' '}
                {missing === 1 ? 'is' : 'are'} not on this page of the desk, so{' '}
                {missing === 1 ? 'it is' : 'they are'} not ticked.
              </p>
            )}
            <ul className="min-h-0 flex-1 overflow-y-auto max-lg:max-h-[520px]">
              {rows.map((o) => (
                <QueueRow
                  key={o.order_id}
                  o={o}
                  onShipTogether={setShipGroup}
                  onNotSame={setNotSame}
                  checked={selected.has(o.order_id)}
                  only={selected.size === 1 && selected.has(o.order_id)}
                  onCheck={() => {
                    setSelected((s) => {
                      const n = new Set(s);
                      if (n.has(o.order_id)) n.delete(o.order_id);
                      else n.add(o.order_id);
                      return n;
                    });
                  }}
                  onOpen={() => {
                    setSelected(new Set([o.order_id]));
                    toPanel();
                  }}
                />
              ))}
              {query.isError && (
                <li className="px-6 py-14 text-center">
                  <p className="text-sm font-medium">The desk could not load</p>
                  <p className="mt-1 text-13 text-ink-muted">
                    The server did not answer.{' '}
                    <button
                      className="font-medium text-brand-600 hover:underline"
                      onClick={() => void query.refetch()}
                    >
                      Try again
                    </button>
                  </p>
                </li>
              )}
              {query.isSuccess && rows.length === 0 && (
                <li className="px-6 py-14 text-center">
                  <p className="text-sm font-medium">Nothing to dispatch here</p>
                  <p className="mt-1 text-13 text-ink-muted">
                    {search.due || search.channel
                      ? 'Choose another filter to see the rest of the queue.'
                      : 'Every order is labelled. New orders appear here as they arrive.'}
                  </p>
                </li>
              )}
            </ul>
            {total > PAGE && (
              <div className="flex items-center gap-3 border-t border-divider px-4 py-2 text-13">
                <span className="num text-ink-muted">
                  {formatInt((page - 1) * PAGE + 1)}–{formatInt(Math.min(total, page * PAGE))} of{' '}
                  {formatInt(total)}
                </span>
                <span className="ml-auto flex gap-2">
                  <Button
                    size="sm"
                    disabled={page === 1}
                    onClick={() => {
                      setSearch({ page: page - 1 === 1 ? undefined : page - 1 });
                    }}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    disabled={page * PAGE >= total}
                    onClick={() => {
                      setSearch({ page: page + 1 });
                    }}
                  >
                    Next
                  </Button>
                </span>
              </div>
            )}
          </section>

          <aside
            id="label-panel"
            aria-label="Labels"
            className="min-h-0 scroll-mt-4 lg:overflow-y-auto"
          >
            {batch ? (
              <Results
                start={batch}
                packingSlips={settings.data?.packing_slip_enabled ?? false}
                onDone={() => {
                  setBatch(null);
                  setSelected(new Set());
                }}
              />
            ) : (
              <LabelPanel
                rows={selectedRows}
                carriers={carriers.data ?? []}
                carriersReady={carriers.isSuccess}
                packagingG={settings.data?.packaging_allowance_g ?? 0}
                onPickDue={() => {
                  setSelected(new Set(rows.slice(0, MAX_BATCH).map((o) => o.order_id)));
                }}
                dueLabel={
                  search.due === 'overdue'
                    ? 'past ship-by'
                    : search.due === 'today'
                      ? 'due today'
                      : search.due === 'tomorrow'
                        ? 'due tomorrow'
                        : 'shown'
                }
                shown={rows.length}
                onClear={() => {
                  setSelected(new Set());
                }}
                onStarted={setBatch}
              />
            )}
          </aside>
        </div>
      </div>

      {shipGroup && (
        <ShipTogetherDialog
          groupId={shipGroup}
          members={groupMembers(shipGroup)}
          carriers={carriers.data ?? []}
          packagingAllowanceG={settings.data?.packaging_allowance_g ?? 0}
          onClose={() => {
            setShipGroup(null);
          }}
          onStarted={(b) => {
            setBatch(b);
            setSelected(new Set());
          }}
        />
      )}
      {notSame && (
        <NotSameBuyerDialog
          group={{
            id: notSame.id,
            size: notSame.size,
            memberRefs: groupMembers(notSame.id).map((m) => m.order_ref),
          }}
          onOpenChange={(open) => {
            if (!open) setNotSame(null);
          }}
        />
      )}

      {/* Tablet: the panel sits below the queue, so keep a way to reach it. */}
      {selected.size > 0 && !batch && (
        <div className="sticky bottom-0 flex items-center gap-3 border-t border-border bg-card px-4 py-3 shadow-pop lg:hidden">
          <span className="num text-sm font-medium">{formatInt(selected.size)} selected</span>
          <button
            onClick={toPanel}
            className="ml-auto h-10 rounded-ctl bg-brand-700 px-4 text-13 font-medium text-white hover:bg-brand-800"
          >
            Go to labels
          </button>
        </div>
      )}
    </div>
  );
}

function Pill({
  active,
  count,
  alarm,
  onClick,
  children,
}: {
  active: boolean;
  count: number | undefined;
  alarm?: boolean | undefined;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex h-8 items-center gap-2 rounded-full px-3 text-13 whitespace-nowrap',
        active ? 'bg-side font-medium text-white' : 'text-ink-muted hover:bg-hover hover:text-ink',
      )}
    >
      {alarm && (
        <OctagonAlert
          className={cn('size-3.5', active ? 'text-white' : 'text-danger')}
          aria-hidden
        />
      )}
      {children}
      {count !== undefined && (
        <span
          className={cn(
            'num rounded-full px-2 text-xs leading-[18px] font-medium',
            active ? 'bg-white/15 text-white' : 'bg-[#e2e5ea] text-ink-muted',
          )}
        >
          {formatInt(count)}
        </span>
      )}
    </button>
  );
}

function ShipByText({ shipBy }: { shipBy: string }) {
  const d = daysFromToday(shipBy);
  if (Date.parse(shipBy) < Date.now()) {
    return (
      <span className="flex items-center justify-end gap-1 font-medium text-danger">
        <OctagonAlert className="size-3.5" aria-hidden />
        {overdueText(shipBy)}
      </span>
    );
  }
  if (d === 0) return <span className="font-medium">Today, {formatTime(shipBy)}</span>;
  if (d === 1) return <span>Tomorrow, {formatTime(shipBy)}</span>;
  return <span>In {d} days</span>;
}

function QueueRow({
  o,
  checked,
  only,
  onCheck,
  onOpen,
  onShipTogether,
  onNotSame,
}: {
  o: Row;
  checked: boolean;
  only: boolean;
  onCheck: () => void;
  onOpen: () => void;
  onShipTogether: (groupId: string) => void;
  onNotSame: (group: RowGroup) => void;
}) {
  const group = o.rowGroup;
  const warn = o.flags.filter((f) => f !== 'fba');
  return (
    <li
      className={cn(
        'relative flex min-h-16 flex-wrap items-center gap-x-3 border-b border-divider pr-4 pl-4 last:border-0',
        checked ? 'bg-selected' : group ? `${GROUP_TONE} hover:bg-hover` : 'hover:bg-hover',
        only && 'shadow-[inset_3px_0_0_var(--color-side)]',
      )}
    >
      {group && <GroupRail group={group} />}
      <label className="-my-2 -ml-2 grid size-10 shrink-0 cursor-pointer place-items-center">
        <input
          type="checkbox"
          className="size-4"
          checked={checked}
          onChange={onCheck}
          aria-label={`Select order ${o.order_ref}`}
        />
      </label>
      <button onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 py-2.5 text-left">
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="ref truncate text-13 font-medium text-ink">{o.order_ref}</span>
            {group && group.index > 0 && <GroupPosition group={group} />}
            <span className="inline-grid grid-cols-[18px_auto] items-center gap-x-1.5 text-xs">
              <ChannelMark channel={o.provider as Channel} />
            </span>
          </span>
          <span className="num mt-0.5 block truncate text-xs text-ink-muted">
            {o.item_count} item{o.item_count === 1 ? '' : 's'}, {formatPence(o.total_gross_pence)}
            {o.buyer && `, ${[o.buyer.name, o.buyer.postcode].filter(Boolean).join(', ')}`}
          </span>
          {warn.length > 0 && (
            <span className="mt-1 flex flex-wrap gap-x-3">
              {warn.map((f) => {
                const F = FLAG[f];
                const Icon = F.icon;
                return (
                  <span
                    key={f}
                    className={cn(
                      'inline-flex items-center gap-1 text-xs font-medium',
                      F.className,
                    )}
                  >
                    <Icon className="size-3.5" aria-hidden /> {F.label}
                  </span>
                );
              })}
            </span>
          )}
        </span>
        {o.ship_by && (
          <span className="num shrink-0 text-right text-13">
            <ShipByText shipBy={o.ship_by} />
            <span className="block text-xs text-ink-muted">{formatDate(o.ship_by)}</span>
          </span>
        )}
      </button>
      {group?.index === 0 && (
        <span className="-mt-1 flex basis-full flex-wrap items-center gap-x-3 gap-y-1 pb-2.5 pl-10">
          <GroupChip
            group={group}
            onShipTogether={() => {
              onShipTogether(group.id);
            }}
            onNotSame={() => {
              onNotSame(group);
            }}
          />
          {group.hidden > 0 && (
            <span className="text-xs text-ink-muted">
              +{group.hidden} related order{group.hidden === 1 ? '' : 's'} not on this page
            </span>
          )}
        </span>
      )}
    </li>
  );
}

/* ---------- label panel ---------- */

interface RowChoice {
  choice: string | null;
  grams: number;
  parcels: number;
  checked: boolean;
  /** Lines left out of this label (eBay partial dispatch only). */
  leaveOut: Set<string>;
  /** The lines to send when some are left out; null sends the whole order. */
  lineIds: string[] | null;
}

function LabelPanel(props: {
  rows: Row[];
  carriers: CarrierAccount[];
  carriersReady: boolean;
  packagingG: number;
  shown: number;
  dueLabel: string;
  onPickDue: () => void;
  onClear: () => void;
  onStarted: (b: LabelBatch) => void;
}) {
  const { rows, carriers } = props;
  const [state, setState] = useState<Record<string, RowChoice>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const get = (r: DeskRow): RowChoice => {
    const c = startingChoice(r, carriers);
    const s = state[r.order_id];
    // A row touched before the carriers loaded still gets the rule's service once they have.
    if (s) return s.choice === null && c ? { ...s, choice: choiceKey(c) } : s;
    return {
      choice: c ? choiceKey(c) : null,
      grams: r.default_weight_g,
      parcels: 1,
      checked: false,
      leaveOut: new Set(),
      lineIds: null,
    };
  };
  const set = (r: DeskRow, patch: Partial<RowChoice>) => {
    setState((s) => ({ ...s, [r.order_id]: { ...get(r), ...patch } }));
  };

  if (rows.length === 0) {
    return (
      <Panel title="Create labels">
        <div className="px-5 py-8 text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-full bg-surface">
            <Truck className="size-5 text-ink-muted" aria-hidden />
          </span>
          <p className="mt-3 text-sm font-medium">Pick orders to ship</p>
          <p className="mt-1 text-13 text-ink-muted">
            Tick orders in the queue, or start with every order {props.dueLabel}.
          </p>
          {props.shown > 0 && (
            <div className="mt-5 flex flex-col gap-2">
              <Button variant="dark" onClick={props.onPickDue}>
                Select all {props.dueLabel} ({formatInt(Math.min(props.shown, MAX_BATCH))})
              </Button>
            </div>
          )}
        </div>
      </Panel>
    );
  }

  const unchecked = rows.filter((r) => r.flags.includes('address_shortened') && !get(r).checked);
  const noService = rows.filter((r) => !get(r).choice);
  const nothingToSend = rows.some((r) => get(r).lineIds?.length === 0);
  const tooMany = rows.length > MAX_BATCH;

  const create = async () => {
    setBusy(true);
    setError(null);
    const orders: LabelOrderRequest[] = rows.map((r) => {
      const s = get(r);
      const c = parseChoice(s.choice ?? '');
      return {
        order_id: r.order_id,
        carrier_account_id: c.carrierId,
        service_code: c.serviceCode,
        parcels: splitParcels(s.grams, s.parcels),
        ...(r.flags.includes('address_shortened') ? { confirm_shortened: s.checked } : {}),
        ...(s.lineIds ? { line_ids: s.lineIds } : {}),
      };
    });
    const r = await shippingApi.createLabels(orders);
    setBusy(false);
    if (r.ok) props.onStarted(r.body as LabelBatch);
    else setError('The labels could not be asked for. Nothing was bought; try again.');
  };

  const action = (
    <div className="border-t border-divider px-5 py-4">
      {tooMany && (
        <p className="mb-2 text-13 text-danger">
          A batch can hold up to {MAX_BATCH} orders. Untick some first.
        </p>
      )}
      {unchecked.length > 0 && (
        <p className="mb-2 text-13 text-ink-muted">
          Tick that you checked each shortened address before creating labels.
        </p>
      )}
      {!props.carriersReady && (
        <p className="mb-2 text-13 text-ink-muted">Loading carrier services…</p>
      )}
      {props.carriersReady && noService.length > 0 && (
        <p className="mb-2 text-13 text-danger">
          No carrier account can ship right now. Check Connections.
        </p>
      )}
      <Button
        variant="primary"
        className="h-11 w-full text-sm"
        icon={<Tag />}
        busy={busy}
        disabled={
          busy ||
          !props.carriersReady ||
          tooMany ||
          unchecked.length > 0 ||
          noService.length > 0 ||
          nothingToSend
        }
        onClick={() => void create()}
      >
        {rows.length === 1 ? 'Create label' : `Create ${formatInt(rows.length)} labels`}
      </Button>
      {error && (
        <p role="alert" className="mt-2 text-center text-13 text-danger">
          {error}
        </p>
      )}
    </div>
  );

  if (rows.length === 1) {
    const r = rows[0] as Row;
    return (
      <Single
        r={r}
        s={get(r)}
        set={(patch) => {
          set(r, patch);
        }}
        carriers={carriers}
        packagingG={props.packagingG}
        onClear={props.onClear}
        action={action}
      />
    );
  }

  return (
    <Panel
      title={`${formatInt(rows.length)} orders selected`}
      aside={
        <button
          onClick={props.onClear}
          className="flex h-7 items-center gap-1 rounded-ctl px-2 text-13 text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X className="size-4" aria-hidden /> Clear
        </button>
      }
    >
      <p className="px-5 pt-3 text-xs text-ink-muted">
        Service and weight come from your shipping rules. Change any row before creating.
      </p>
      <ul className="mt-2 max-h-[420px] overflow-y-auto px-5">
        {rows.map((r) => {
          const s = get(r);
          return (
            <li key={r.order_id} className="border-b border-divider py-2.5 last:border-0">
              <div className="grid grid-cols-[minmax(0,1fr)_150px_76px] items-center gap-2">
                <span className="min-w-0">
                  <span className="ref block truncate text-13 font-medium">{r.order_ref}</span>
                  <span className="block truncate text-xs text-ink-muted">
                    {isSuggested(r, s.choice ? parseChoice(s.choice) : null)
                      ? (r.suggestion?.rule_name ?? '')
                      : 'Changed by you'}
                  </span>
                </span>
                <ServiceSelect
                  label={`Service for ${r.order_ref}`}
                  carriers={carriers}
                  value={s.choice}
                  onChange={(v) => {
                    set(r, { choice: v });
                  }}
                  className="h-8 w-full rounded-ctl border border-border bg-card pl-2 text-xs"
                />
                <label className="flex h-8 items-center rounded-ctl border border-border pr-2 focus-within:border-brand-600">
                  <span className="sr-only">Weight for {r.order_ref} in kg</span>
                  <NumberField
                    inputMode="decimal"
                    value={s.grams}
                    format={kg}
                    parse={parseKg}
                    onCommit={(g) => {
                      set(r, { grams: g });
                    }}
                    className="num w-full min-w-0 bg-transparent pl-2 text-right text-xs outline-none"
                  />
                  <span className="pl-1 text-xs text-ink-muted">kg</span>
                </label>
              </div>
              {r.flags.includes('address_shortened') && (
                <ShortenedCheck
                  ref_={r.order_ref}
                  checked={s.checked}
                  onChange={(v) => {
                    set(r, { checked: v });
                  }}
                />
              )}
            </li>
          );
        })}
      </ul>
      {action}
    </Panel>
  );
}

function ServiceSelect({
  label,
  carriers,
  value,
  onChange,
  className,
}: {
  label: string;
  carriers: CarrierAccount[];
  value: string | null;
  onChange: (v: string | null) => void;
  className: string;
}) {
  return (
    <select
      aria-label={label}
      value={value ?? ''}
      onChange={(e) => {
        onChange(e.target.value || null);
      }}
      className={className}
    >
      {!value && <option value="">Choose a service</option>}
      {serviceOptions(carriers).map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>
          {o.label}
          {o.note ? ` (${o.note})` : ''}
        </option>
      ))}
    </select>
  );
}

function ShortenedCheck({
  ref_,
  checked,
  onChange,
}: {
  ref_: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="mt-1.5 flex items-start gap-2 text-xs">
      <input
        type="checkbox"
        className="mt-px size-3.5"
        checked={checked}
        aria-label={`I checked the shortened address on ${ref_}`}
        onChange={(e) => {
          onChange(e.target.checked);
        }}
      />
      <span>The address was shortened to fit the carrier. I checked it.</span>
    </label>
  );
}

function Single(props: {
  r: Row;
  s: RowChoice;
  set: (patch: Partial<RowChoice>) => void;
  carriers: CarrierAccount[];
  packagingG: number;
  onClear: () => void;
  action: ReactNode;
}) {
  const { r, s } = props;
  const { session } = useAppState();
  const canSeeOrder = !!session?.tabs.includes('orders');
  // The lines to pack come from the order page's route (Orders tab); masked buyer values only.
  const detail = useQuery({
    queryKey: ['order', r.order_id, 'desk'],
    queryFn: () => ordersApi.get(r.order_id),
    enabled: canSeeOrder,
    gcTime: 0,
    retry: false,
  });
  // ORD-5: full details only on request, logged, held in this panel's state only.
  const [full, setFull] = useState<OrderCustomer | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);
  const reveal = async () => {
    setRevealError(null);
    const res = await ordersApi.customer(r.order_id);
    if (res.ok) setFull(res.body as OrderCustomer);
    else
      setRevealError(
        res.status === 404
          ? 'The customer details are no longer held.'
          : 'The address could not be shown. Try again.',
      );
  };
  const choice = s.choice ? parseChoice(s.choice) : null;
  const field =
    'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';
  return (
    <Panel
      title={
        canSeeOrder ? (
          <Link
            to="/orders/$orderId"
            params={{ orderId: r.order_id }}
            className="ref hover:text-brand-600 hover:underline"
          >
            {r.order_ref}
          </Link>
        ) : (
          <span className="ref">{r.order_ref}</span>
        )
      }
      aside={
        <button
          onClick={props.onClear}
          className="flex h-7 items-center gap-1 rounded-ctl px-2 text-13 text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X className="size-4" aria-hidden /> Close
        </button>
      }
    >
      {canSeeOrder && (
        <div className="px-5 pt-4">
          <h3 className="text-xs font-medium text-ink-muted">Pack</h3>
          <ul className="mt-2 flex flex-col gap-2">
            {(detail.data?.lines ?? []).map((l) => (
              <li key={l.id} className="flex items-center gap-3">
                {r.partial_dispatch && (
                  <input
                    type="checkbox"
                    className="size-4"
                    aria-label={`Send ${l.sku ?? l.external_sku ?? 'this item'} now`}
                    checked={!s.leaveOut.has(l.id)}
                    onChange={() => {
                      const n = new Set(s.leaveOut);
                      if (n.has(l.id)) n.delete(l.id);
                      else n.add(l.id);
                      const all = detail.data?.lines.map((x) => x.id) ?? [];
                      props.set({
                        leaveOut: n,
                        lineIds: n.size === 0 ? null : all.filter((id) => !n.has(id)),
                      });
                    }}
                  />
                )}
                <span className="num grid h-8 min-w-8 place-items-center rounded-ctl bg-surface px-2 text-sm font-semibold">
                  {l.quantity}
                </span>
                <span className="min-w-0 text-13">
                  <span className="block truncate font-medium">{l.title ?? 'Untitled item'}</span>
                  <span className="block truncate text-xs text-ink-muted">
                    SKU {l.sku ?? l.external_sku ?? '-'}
                  </span>
                </span>
              </li>
            ))}
            {!detail.data && !detail.isError && <li className="h-8" aria-busy />}
          </ul>
          {r.partial_dispatch && (
            <p className="mt-2 text-xs text-ink-muted">
              eBay lets you send part of this order now. Untick what ships later.
            </p>
          )}
        </div>
      )}

      <div className="mt-4 border-t border-divider px-5 pt-4">
        <h3 className="text-xs font-medium text-ink-muted">Ship to</h3>
        {full ? (
          <address className="mt-1.5 text-13 leading-5 not-italic">
            <span className="font-semibold">{full.name}</span>
            {[full.address_line1, full.address_line2, full.town].filter(Boolean).map((l) => (
              <span key={l}>, {l}</span>
            ))}
            , <span className="font-medium">{full.postcode}</span>
          </address>
        ) : (
          <div className="mt-1.5 flex items-center justify-between gap-3 text-13">
            <span>
              {r.buyer ? [r.buyer.name, r.buyer.postcode].filter(Boolean).join(', ') : '-'}
            </span>
            {canSeeOrder && r.buyer && (
              <Button size="sm" variant="ghost" icon={<Eye />} onClick={() => void reveal()}>
                Show address
              </Button>
            )}
          </div>
        )}
        {revealError && (
          <p role="alert" className="mt-1.5 text-xs text-danger">
            {revealError}
          </p>
        )}
        <p className="mt-1.5 flex items-center gap-1.5 text-xs text-ink-muted">
          <Eye className="size-3.5" aria-hidden /> Each view of customer details is logged.
        </p>
        {r.flags.includes('address_shortened') && (
          <ShortenedCheck
            ref_={r.order_ref}
            checked={s.checked}
            onChange={(v) => {
              props.set({ checked: v });
            }}
          />
        )}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 border-t border-divider px-5 pt-4 pb-1">
        <label className="col-span-2 text-xs font-medium text-ink-muted">
          Carrier and service
          <ServiceSelect
            label="Carrier and service"
            carriers={props.carriers}
            value={s.choice}
            onChange={(v) => {
              props.set({ choice: v });
            }}
            className={cn(field, 'mt-1.5 font-normal text-ink')}
          />
          <span className="mt-1 block font-normal">
            {r.suggestion
              ? isSuggested(r, choice)
                ? `Chosen by the rule “${r.suggestion.rule_name}”.`
                : `Changed by you; the rule “${r.suggestion.rule_name}” suggested another service.`
              : 'No shipping rule matched; choose a service.'}
          </span>
        </label>
        <label className="text-xs font-medium text-ink-muted">
          Parcels
          <NumberField
            inputMode="numeric"
            value={s.parcels}
            format={String}
            parse={parseParcels}
            onCommit={(n) => {
              props.set({ parcels: n });
            }}
            className={cn(field, 'num mt-1.5 font-normal text-ink')}
          />
        </label>
        <label className="text-xs font-medium text-ink-muted">
          Weight (kg)
          <NumberField
            inputMode="decimal"
            value={s.grams}
            format={kg}
            parse={parseKg}
            onCommit={(g) => {
              props.set({ grams: g });
            }}
            className={cn(field, 'num mt-1.5 font-normal text-ink')}
          />
        </label>
        <p className="col-span-2 text-xs text-ink-muted">
          Items {kg(Math.max(0, r.default_weight_g - props.packagingG))} kg plus{' '}
          {kg(props.packagingG)} kg packaging
          {s.parcels > 1 ? `, split over ${String(s.parcels)} parcels` : ''}.
        </p>
      </div>
      {props.action}
    </Panel>
  );
}
