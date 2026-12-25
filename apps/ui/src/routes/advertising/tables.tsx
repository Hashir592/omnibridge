/** The lists of the Advertising screens: a name, its settings, and the same figures everywhere. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Pencil } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Button } from '../../kit/Button.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Switch } from '../../kit/Switch.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { SearchBox } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatInt, formatPence } from '../../lib/format.ts';
import { useFirstPageWhenEmpty, useSearchDraft } from '../finance/parts.tsx';
import { counted } from '../sales-profit-rules.ts';
import {
  adsApi,
  type AdsAdGroupRow,
  type AdsCampaignRow,
  type AdsEdit,
  type AdsList,
  type AdsMetrics,
  type AdsProductRow,
  type AdsSearchTermRow,
  type AdsSort,
  type AdsState,
  type AdsTargetRow,
} from './api.ts';
import { MoneyDialog, useEdits, type MoneyEdit } from './edits.tsx';
import {
  canEdit,
  EditMark,
  Failed,
  Provisional,
  StateLabel,
  useAdsSearch,
  useProfiles,
  whileWaiting,
} from './parts.tsx';
import {
  change,
  MATCH,
  money,
  PRODUCT,
  roas,
  share,
  STATE,
  targetText,
  type rangeQuery,
} from './rules.ts';

type RangeQuery = ReturnType<typeof rangeQuery>;
interface Row {
  metrics: AdsMetrics;
  before: AdsMetrics;
}
interface Column<T> {
  label: string;
  cell: (row: T) => ReactNode;
  className?: string;
}

const FIGURES: Array<[label: string, sort: AdsSort | null, of: (m: AdsMetrics) => string]> = [
  ['Spend', 'spend', (m) => formatPence(m.spend_pence)],
  ['Sales', 'sales', (m) => formatPence(m.sales_pence)],
  ['ACOS', 'acos', (m) => share(m.acos_bp)],
  ['ROAS', null, (m) => roas(m.roas_hundredths)],
  ['Orders', 'orders', (m) => formatInt(m.orders)],
  ['Clicks', 'clicks', (m) => formatInt(m.clicks)],
  ['Cost per click', null, (m) => money(m.cpc_pence)],
];
const COMPARED: Partial<Record<string, keyof AdsMetrics>> = {
  Spend: 'spend_pence',
  Sales: 'sales_pence',
};

/** The table itself: sortable figures, and a last line that adds up all pages. */
export function MetricTable<T extends Row>({
  label,
  name,
  columns = [],
  list,
  idOf,
  select,
  action,
}: {
  label: string;
  name: Column<T>;
  columns?: Array<Column<T>>;
  list: AdsList<T>;
  idOf: (row: T) => string;
  select?: {
    picked: ReadonlySet<string>;
    may: (row: T) => boolean;
    /** The row's name, for its tick box. */
    nameOf: (row: T) => string;
    onPick: (ids: Set<string>) => void;
  };
  action?: (row: T) => ReactNode;
}) {
  const { search, set } = useAdsSearch();
  const sort = search.sort ?? 'spend';
  const th =
    'h-10 border-b border-divider px-3 text-xs font-medium whitespace-nowrap text-ink-muted first:pl-5 last:pr-5';
  const head = (text: string, by: AdsSort | null, right: boolean) => {
    if (by === null)
      return (
        <th key={text} scope="col" className={cn(th, right ? 'text-right' : 'text-left')}>
          {text}
        </th>
      );
    const on = sort === by;
    // A name goes A to Z; the server turns that round only when asked.
    const up = by === 'name' ? search.order !== undefined || !on : on && search.order === 'asc';
    const Arrow = up ? ArrowUp : ArrowDown;
    return (
      <th
        key={text}
        scope="col"
        aria-sort={on ? (up ? 'ascending' : 'descending') : undefined}
        className={cn(th, right ? 'text-right' : 'text-left')}
      >
        <button
          type="button"
          className={cn('inline-flex items-center gap-1 hover:text-ink', on && 'text-ink')}
          onClick={() => {
            const asc =
              by === 'name' ? !on || search.order !== 'asc' : on && search.order !== 'asc';
            set({ sort: by === 'spend' ? undefined : by, order: asc ? 'asc' : undefined });
          }}
        >
          {text}
          {on && <Arrow className="size-3.5" aria-hidden />}
        </button>
      </th>
    );
  };
  const may = select ? list.items.filter((r) => select.may(r)).map(idOf) : [];
  const all = may.length > 0 && may.every((id) => select?.picked.has(id));
  const pick = (ids: string[], on: boolean) => {
    if (!select) return;
    const next = new Set(select.picked);
    for (const id of ids)
      if (on) next.add(id);
      else next.delete(id);
    select.onPick(next);
  };
  const td = 'px-3 first:pl-5 last:pr-5';
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={label}>
      <table aria-label={label} className="w-full border-collapse text-13">
        <thead>
          <tr className="bg-rail">
            {select && (
              <th scope="col" className={cn(th, 'w-10 pr-0')}>
                <input
                  type="checkbox"
                  className="block size-4"
                  aria-label="Pick every row of this page"
                  checked={all}
                  disabled={may.length === 0}
                  onChange={(e) => {
                    pick(may, e.target.checked);
                  }}
                />
              </th>
            )}
            {head(name.label, 'name', false)}
            {columns.map((c) => head(c.label, null, false))}
            {FIGURES.map(([text, by]) => head(text, by, true))}
            {action && (
              <th scope="col" className={cn(th, 'text-right')}>
                Actions
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {list.items.map((r) => {
            const id = idOf(r);
            return (
              <tr key={id} className="h-14 border-b border-divider hover:bg-hover">
                {select && (
                  <td className={cn(td, 'pr-0')}>
                    <input
                      type="checkbox"
                      className="block size-4"
                      aria-label={`Pick ${select.nameOf(r)}`}
                      checked={select.picked.has(id)}
                      disabled={!select.may(r)}
                      onChange={(e) => {
                        pick([id], e.target.checked);
                      }}
                    />
                  </td>
                )}
                <th
                  scope="row"
                  className={cn(
                    td,
                    'max-w-[320px] min-w-52 py-2 text-left font-normal',
                    name.className,
                  )}
                >
                  {name.cell(r)}
                </th>
                {columns.map((c) => (
                  <td key={c.label} className={cn(td, 'whitespace-nowrap', c.className)}>
                    {c.cell(r)}
                  </td>
                ))}
                {FIGURES.map(([text, , of]) => {
                  const key = COMPARED[text];
                  const diff = key ? change(r.metrics[key], r.before[key]) : null;
                  return (
                    <td key={text} className={cn(td, 'num text-right whitespace-nowrap')}>
                      {of(r.metrics)}
                      {diff !== null && (
                        <span className="block text-xs leading-4 text-ink-muted">{diff}</span>
                      )}
                    </td>
                  );
                })}
                {action && <td className={cn(td, 'text-right whitespace-nowrap')}>{action(r)}</td>}
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="h-12 bg-rail font-semibold">
            {select && <td />}
            <th scope="row" className={cn(td, 'text-left whitespace-nowrap')}>
              <span className="inline-flex items-center gap-2">
                All {formatInt(list.total)}
                {list.totalCapped && '+'}
                {list.totals.provisional && <Provisional />}
              </span>
            </th>
            {columns.map((c) => (
              <td key={c.label} />
            ))}
            {FIGURES.map(([text, , of]) => (
              <td key={text} className={cn(td, 'num text-right whitespace-nowrap')}>
                {of(list.totals.metrics)}
              </td>
            ))}
            {action && <td />}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** One list with its search, its empty and failed states, and its pages. */
export function ListOf<T extends Row>({
  what,
  noun,
  queryKey,
  read,
  waiting,
  toolbar,
  bulk,
  empty,
  children,
}: {
  /** For the search box and the failed state, for example "Campaigns". */
  what: string;
  noun: string;
  queryKey: readonly unknown[];
  read: (q: Pick<AdsPageQuery, 'sort' | 'order' | 'q' | 'page' | 'limit'>) => Promise<AdsList<T>>;
  waiting?: (rows: T[]) => number | false;
  toolbar?: ReactNode;
  /** Actions on the picked rows of this page. */
  bulk?: (rows: T[]) => ReactNode;
  empty: string;
  children: (list: AdsList<T>) => ReactNode;
}) {
  const { session, persona } = useAppState();
  const { search, set } = useAdsSearch();
  const page = search.page ?? 1;
  const limit = search.size ?? 50;
  const sort = search.sort ?? 'spend';
  const q = {
    sort,
    order: search.order ?? (sort === 'name' ? ('asc' as const) : ('desc' as const)),
    page,
    limit,
    ...(search.q ? { q: search.q } : {}),
  };
  const [draft, setDraft] = useSearchDraft(search.q, (v) => {
    set({ q: v });
  });
  const list = useQuery({
    queryKey: ['ads', ...queryKey, persona, q],
    queryFn: () => read(q),
    enabled: !!session,
    placeholderData: keepPreviousData,
    refetchInterval: (s) => waiting?.(s.state.data?.items ?? []) ?? false,
  });
  useFirstPageWhenEmpty(page, list.data, () => {
    set({});
  });
  const d = list.data;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-5 py-3">
        <SearchBox
          label={`Search ${what.toLowerCase()}`}
          placeholder={`Search ${what.toLowerCase()}`}
          value={draft}
          maxLength={100}
          onChange={setDraft}
        />
        {toolbar}
        {d && bulk?.(d.items)}
      </div>
      {list.isError ? (
        <Failed what={what} retry={() => void list.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-72" />
      ) : d.total === 0 ? (
        <EmptyState
          title={search.q ? 'Nothing matches your search' : `No ${noun} here`}
          body={search.q ? 'Try fewer or other words.' : empty}
        />
      ) : (
        <div
          aria-busy={list.isPlaceholderData || undefined}
          className={cn(list.isPlaceholderData && 'opacity-60')}
        >
          {children(d)}
          <div className="border-t border-divider px-5 pb-3">
            <Pager
              page={page}
              size={limit}
              total={d.total}
              totalCapped={d.totalCapped}
              noun={noun}
              onPage={(p) => {
                set({ page: p === 1 ? undefined : p });
              }}
              onSize={(size) => {
                set({ size: size === 50 ? undefined : size });
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
type AdsPageQuery = Parameters<typeof adsApi.targets>[0];

// ---- Cells -------------------------------------------------------------------------------------

/** A money setting that opens its editor; plain text for who may not change it. */
function MoneyCell({
  pence,
  sub,
  label,
  onEdit,
}: {
  pence: number | null;
  sub?: string | undefined;
  label: string;
  onEdit?: (() => void) | undefined;
}) {
  const value = (
    <span className="num">
      {money(pence)}
      {sub && <span className="block text-xs leading-4 text-ink-muted">{sub}</span>}
    </span>
  );
  if (!onEdit) return value;
  return (
    <button
      type="button"
      aria-label={`${label}, now ${money(pence)}`}
      onClick={onEdit}
      className="group -ml-2 inline-flex min-h-9 items-center gap-2 rounded-ctl px-2 text-left hover:bg-surface"
    >
      {value}
      <Pencil className="size-3.5 text-ink-muted" aria-hidden />
    </button>
  );
}

/** On or paused. While an edit waits the switch rests, so that the next one starts from the truth. */
export function StateSwitch({
  name,
  row,
  may,
  edit,
}: {
  name: string;
  row: { state: AdsState; waiting_changes: number };
  may: boolean;
  edit: (from: 'enabled' | 'paused', to: 'enabled' | 'paused') => AdsEdit;
}) {
  const { send, busy } = useEdits();
  const { state } = row;
  if (!may || state === 'archived') return <StateLabel state={state} />;
  return (
    <span className="inline-flex items-center gap-2">
      <Switch
        label={`${name} is on`}
        checked={state === 'enabled'}
        disabled={busy || row.waiting_changes > 0}
        onChange={(on) => void send([edit(state, on ? 'enabled' : 'paused')])}
      />
      <span className={cn(state === 'paused' && 'text-ink-muted')}>{STATE[state]}</span>
    </span>
  );
}

const Named = ({
  children,
  sub,
  mark,
}: {
  children: ReactNode;
  sub?: ReactNode;
  mark?: ReactNode;
}) => (
  <span className="flex min-w-0 flex-col gap-0.5">
    <span className="font-medium break-words">{children}</span>
    {sub && <span className="text-xs text-ink-muted">{sub}</span>}
    {mark}
  </span>
);

/** Pause or switch on every picked row at once (AD-2 asks first). */
export function BulkState<T extends { state: AdsState }>({
  rows,
  noun,
  edit,
  onSent,
}: {
  rows: T[];
  noun: [string, string];
  edit: (row: T, from: 'enabled' | 'paused', to: 'enabled' | 'paused') => AdsEdit;
  onSent: () => void;
}) {
  const { send, busy } = useEdits();
  if (rows.length === 0) return null;
  const go = async (to: 'enabled' | 'paused') => {
    const from = to === 'enabled' ? 'paused' : 'enabled';
    if (await send(rows.filter((r) => r.state === from).map((r) => edit(r, from, to)))) onSent();
  };
  const has = (s: AdsState) => rows.some((r) => r.state === s);
  return (
    <span
      className="ml-auto flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Picked rows"
    >
      <span className="num text-13 text-ink-muted">{counted(rows.length, ...noun)} picked</span>
      <Button size="sm" disabled={busy || !has('enabled')} onClick={() => void go('paused')}>
        Pause
      </Button>
      <Button size="sm" disabled={busy || !has('paused')} onClick={() => void go('enabled')}>
        Switch on
      </Button>
    </span>
  );
}

// ---- The lists ---------------------------------------------------------------------------------

export function CampaignsList({ range, toolbar }: { range: RangeQuery; toolbar?: ReactNode }) {
  const { search, set } = useAdsSearch();
  const profiles = useProfiles().data;
  const [money, setMoney] = useState<MoneyEdit | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const query = {
    ...range,
    ...(search.type ? { ad_product: search.type } : {}),
    ...(search.state ? { state: search.state } : {}),
  };
  const may = (c: AdsCampaignRow) => canEdit(profiles, c.profile_id) && c.state !== 'archived';
  const open = (id: string, part?: 'changes') => {
    set({ campaign: id, part, q: undefined, sort: undefined, order: undefined }, true);
  };
  return (
    <>
      <ListOf<AdsCampaignRow>
        what="Campaigns"
        noun="campaigns"
        queryKey={['campaigns', query]}
        read={(q) => adsApi.campaigns({ ...query, ...q })}
        waiting={whileWaiting}
        empty="Choose another period, type or state."
        toolbar={toolbar}
        bulk={(rows) => (
          <BulkState
            rows={rows.filter((r) => picked.has(r.id) && may(r))}
            noun={['campaign', 'campaigns']}
            edit={(c, from_state, state) => ({
              kind: 'campaign_state',
              campaign_id: c.id,
              from_state,
              state,
            })}
            onSent={() => {
              setPicked(new Set());
            }}
          />
        )}
      >
        {(list) => (
          <MetricTable
            label="Campaigns"
            list={list}
            idOf={(c) => c.id}
            select={{
              picked,
              onPick: setPicked,
              may: (c) => may(c) && c.waiting_changes === 0,
              nameOf: (c) => c.name,
            }}
            name={{
              label: 'Campaign',
              cell: (c) => (
                <Named
                  sub={`${PRODUCT[c.ad_product]}${c.targeting ? `, ${c.targeting === 'auto' ? 'automatic' : 'manual'}` : ''}`}
                  mark={
                    <EditMark
                      row={c}
                      onWhy={() => {
                        open(c.id, 'changes');
                      }}
                    />
                  }
                >
                  <button
                    type="button"
                    className="text-left font-medium hover:text-brand-600 hover:underline"
                    onClick={() => {
                      open(c.id);
                    }}
                  >
                    {c.name}
                  </button>
                </Named>
              ),
            }}
            columns={[
              {
                label: 'State',
                cell: (c) => (
                  <StateSwitch
                    name={c.name}
                    row={c}
                    may={may(c)}
                    edit={(from_state, state) => ({
                      kind: 'campaign_state',
                      campaign_id: c.id,
                      from_state,
                      state,
                    })}
                  />
                ),
              },
              {
                label: 'Budget',
                cell: (c) => <BudgetCell c={c} may={may(c)} onEdit={setMoney} />,
              },
            ]}
          />
        )}
      </ListOf>
      {money && (
        <MoneyDialog
          m={money}
          onClose={() => {
            setMoney(null);
          }}
        />
      )}
    </>
  );
}

export function BudgetCell({
  c,
  may,
  onEdit,
}: {
  c: Pick<AdsCampaignRow, 'id' | 'name' | 'budget' | 'waiting_changes'>;
  may: boolean;
  onEdit: (m: MoneyEdit) => void;
}) {
  const { budget } = c;
  if (!budget) return <span className="text-ink-muted">Not known</span>;
  const daily = budget.period === 'daily';
  return (
    <MoneyCell
      pence={budget.amount_pence}
      sub={daily ? 'a day' : 'in total'}
      label={`Change the budget of ${c.name}`}
      onEdit={
        may && c.waiting_changes === 0
          ? () => {
              onEdit({
                of: c.name,
                what: daily ? 'budget' : 'lifetime budget',
                from: budget.amount_pence,
                edit: (amount_pence) => ({
                  kind: 'campaign_budget',
                  campaign_id: c.id,
                  from_pence: budget.amount_pence,
                  amount_pence,
                }),
              });
            }
          : undefined
      }
    />
  );
}

export function AdGroupsList({
  range,
  campaign,
  may,
}: {
  range: RangeQuery;
  campaign: string;
  may: boolean;
}) {
  const { set } = useAdsSearch();
  const [money, setMoney] = useState<MoneyEdit | null>(null);
  const query = { ...range, campaign_id: campaign };
  return (
    <>
      <ListOf<AdsAdGroupRow>
        what="Ad groups"
        noun="ad groups"
        queryKey={['ad-groups', query]}
        read={(q) => adsApi.adGroups({ ...query, ...q })}
        waiting={whileWaiting}
        empty="This campaign has no ad group yet."
      >
        {(list) => (
          <MetricTable
            label="Ad groups"
            list={list}
            idOf={(g) => g.id}
            name={{
              label: 'Ad group',
              cell: (g) => (
                <Named
                  mark={
                    <EditMark
                      row={g}
                      onWhy={() => {
                        set({ part: 'changes' });
                      }}
                    />
                  }
                >
                  {g.name}
                </Named>
              ),
            }}
            columns={[
              { label: 'State', cell: (g) => <StateLabel state={g.state} /> },
              {
                label: 'Default bid',
                cell: (g) => (
                  <MoneyCell
                    pence={g.default_bid_pence}
                    label={`Change the default bid of ${g.name}`}
                    onEdit={
                      may && g.default_bid_pence !== null && g.waiting_changes === 0
                        ? () => {
                            const from = g.default_bid_pence ?? 0;
                            setMoney({
                              of: g.name,
                              what: 'bid',
                              from,
                              edit: (bid_pence) => ({
                                kind: 'ad_group_bid',
                                ad_group_id: g.id,
                                from_pence: from,
                                bid_pence,
                              }),
                            });
                          }
                        : undefined
                    }
                  />
                ),
              },
            ]}
          />
        )}
      </ListOf>
      {money && (
        <MoneyDialog
          m={money}
          onClose={() => {
            setMoney(null);
          }}
        />
      )}
    </>
  );
}

export function TargetsList({
  range,
  campaign,
  may,
  toolbar,
}: {
  range: RangeQuery;
  campaign: string;
  may: boolean;
  toolbar?: ReactNode;
}) {
  const { set } = useAdsSearch();
  const [money, setMoney] = useState<MoneyEdit | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const query = { ...range, campaign_id: campaign };
  const ok = (t: AdsTargetRow) => may && t.state !== 'archived';
  const edit = (
    t: AdsTargetRow,
    from_state: 'enabled' | 'paused',
    state: 'enabled' | 'paused',
  ): AdsEdit => ({ kind: 'target_state', target_id: t.id, from_state, state });
  return (
    <>
      <ListOf<AdsTargetRow>
        what="Keywords and targets"
        noun="keywords and targets"
        queryKey={['targets', query]}
        read={(q) => adsApi.targets({ ...query, ...q })}
        waiting={whileWaiting}
        empty="This campaign has no keyword or target."
        toolbar={toolbar}
        bulk={(rows) => (
          <BulkState
            rows={rows.filter((r) => picked.has(r.id) && ok(r))}
            noun={['row', 'rows']}
            edit={edit}
            onSent={() => {
              setPicked(new Set());
            }}
          />
        )}
      >
        {(list) => (
          <MetricTable
            label="Keywords and targets"
            list={list}
            idOf={(t) => t.id}
            {...(may
              ? {
                  select: {
                    picked,
                    onPick: setPicked,
                    may: (t: AdsTargetRow) => ok(t) && t.waiting_changes === 0,
                    nameOf: (t: AdsTargetRow) => targetText(t),
                  },
                }
              : {})}
            name={{
              label: 'Keyword or target',
              cell: (t) => (
                <Named
                  sub={[t.match_type && MATCH[t.match_type], t.ad_group?.name]
                    .filter(Boolean)
                    .join(', ')}
                  mark={
                    <EditMark
                      row={t}
                      onWhy={() => {
                        set({ part: 'changes' });
                      }}
                    />
                  }
                >
                  {targetText(t)}
                </Named>
              ),
            }}
            columns={[
              {
                label: 'State',
                cell: (t) => (
                  <StateSwitch
                    name={targetText(t)}
                    row={t}
                    may={may}
                    edit={(from, to) => edit(t, from, to)}
                  />
                ),
              },
              {
                label: 'Bid',
                cell: (t) => (
                  <MoneyCell
                    pence={t.bid_pence}
                    sub={t.bid_pence === null ? 'Default bid' : undefined}
                    label={`Change the bid of ${targetText(t)}`}
                    onEdit={
                      ok(t) && t.waiting_changes === 0
                        ? () => {
                            setMoney({
                              of: targetText(t),
                              what: 'bid',
                              from: t.bid_pence,
                              edit: (bid_pence) => ({
                                kind: 'target_bid',
                                target_id: t.id,
                                from_pence: t.bid_pence,
                                bid_pence,
                              }),
                            });
                          }
                        : undefined
                    }
                  />
                ),
              },
            ]}
          />
        )}
      </ListOf>
      {money && (
        <MoneyDialog
          m={money}
          onClose={() => {
            setMoney(null);
          }}
        />
      )}
    </>
  );
}

export function TermsList({
  range,
  campaign,
  action,
}: {
  range: RangeQuery;
  campaign?: string;
  action?: (row: AdsSearchTermRow) => ReactNode;
}) {
  const query = { ...range, ...(campaign ? { campaign_id: campaign } : {}) };
  return (
    <ListOf<AdsSearchTermRow>
      what="Search terms"
      noun="search terms"
      queryKey={['terms', query]}
      read={(q) => adsApi.searchTerms({ ...query, ...q })}
      empty="Amazon lists a search term only once somebody clicked an advert."
      toolbar={
        <p className="text-xs text-ink-muted">
          Only terms with a click, so they can add up to less than the campaigns.
        </p>
      }
    >
      {(list) => (
        <MetricTable
          label="Search terms"
          list={list}
          idOf={(t) => `${t.campaign.id}|${t.ad_group?.id ?? ''}|${t.target?.id ?? ''}|${t.term}`}
          name={{
            label: 'Search term',
            cell: (t) => (
              <Named sub={campaign ? t.ad_group?.name : t.campaign.name}>{t.term}</Named>
            ),
          }}
          columns={[
            {
              label: 'Matched by',
              cell: (t) =>
                t.target ? targetText({ kind: 'auto', text: t.target.text }) : <Dash />,
            },
          ]}
          {...(action ? { action } : {})}
        />
      )}
    </ListOf>
  );
}

const Dash = () => <span className="text-ink-muted">-</span>;

export function ProductsList({ range, campaign }: { range: RangeQuery; campaign?: string }) {
  const query = { ...range, ...(campaign ? { campaign_id: campaign } : {}) };
  return (
    <ListOf<AdsProductRow>
      what="Products"
      noun="products"
      queryKey={['products', query]}
      read={(q) => adsApi.products({ ...query, ...q })}
      empty="No product had an advert shown in this period."
    >
      {(list) => (
        <MetricTable
          label="Advertised products"
          list={list}
          idOf={(p) => `${p.asin ?? ''}|${p.seller_sku ?? ''}`}
          name={{
            label: 'Product',
            cell: (p) =>
              p.master_sku ? (
                <Named sub={p.master_sku.sku}>{p.master_sku.title}</Named>
              ) : (
                <Named
                  sub={
                    p.seller_sku === null && p.asin === null
                      ? 'Amazon names no product, as with Sponsored Brands'
                      : 'Map its listing in Stock & Catalogue to link it'
                  }
                >
                  Not linked to a SKU
                </Named>
              ),
          }}
          columns={[
            { label: 'Seller SKU', cell: (p) => p.seller_sku ?? <Dash /> },
            { label: 'ASIN', cell: (p) => p.asin ?? <Dash /> },
          ]}
        />
      )}
    </ListOf>
  );
}
