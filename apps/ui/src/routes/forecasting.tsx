import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { CircleCheck, CircleHelp, CircleSlash, Clock, Download, OctagonAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { saveFile } from '../auth/api.ts';
import { PageHeader } from '../components/Card.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { SignalLabel, StatusLabel } from '../kit/Badge.tsx';
import { Button } from '../kit/Button.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { useToast } from '../kit/Toast.tsx';
import { EmptyCell, Sub } from '../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../kit/table/Pager.tsx';
import { ColumnPicker, ListToolbar, SearchBox, ViewTabs } from '../kit/table/Toolbar.tsx';
import { cn } from '../lib/cn.ts';
import { formatInt, londonDayKey } from '../lib/format.ts';
import type { PageSize } from '../lib/paging.ts';
import { useFirstPageWhenEmpty, useSearchDraft } from './finance/parts.tsx';
import { forecastApi, type ForecastRow, type ForecastView } from './forecasting-api.ts';

export interface ForecastSearch {
  /** Left out for the first view, what to reorder now or soon. */
  view?: Exclude<ForecastView, 'reorder'> | undefined;
  q?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/forecasting');

const perDay = (n: number) => `${n.toFixed(1)}/day`;
/** Below zero is red with a minus sign, as money is (NFR-9). */
const units = (n: number) => (n < 0 ? `−${formatInt(-n)}` : formatInt(n));

const URGENCY = {
  now: { tone: 'danger', icon: OctagonAlert, label: 'Reorder now' },
  soon: { tone: 'warning', icon: Clock, label: 'Reorder soon' },
  needs_settings: { tone: 'neutral', icon: CircleHelp, label: 'Not set up' },
  ok: { tone: 'success', icon: CircleCheck, label: 'Enough cover' },
  no_sales: { tone: 'neutral', icon: CircleSlash, label: 'No recent sales' },
} as const;

/** FC-1: neither lead time nor safety days: no reorder point, so nothing to suggest either. */
const isUnset = (f: ForecastRow) => f.lead_time_days === null || f.safety_days === null;

const velocity = (id: string, header: string, of: (f: ForecastRow) => number) => ({
  id,
  header,
  width: 80,
  align: 'right' as const,
  optional: true,
  cell: (f: ForecastRow) => <span className="num text-13">{perDay(of(f))}</span>,
});

/** The SKU's page is in Stock & Catalogue: `canOpenSku` is false for a user without that tab. */
const columns = (canOpenSku: boolean): Array<DataColumn<ForecastRow>> => [
  {
    id: 'sku',
    header: 'SKU',
    width: 240,
    cell: (f) => (
      <>
        {canOpenSku ? (
          <Link
            to="/stock/skus/$skuId"
            params={{ skuId: f.sku_id }}
            className="ref truncate text-13 leading-[18px] font-medium text-ink hover:text-brand-600 hover:underline"
          >
            {f.sku}
          </Link>
        ) : (
          <span className="ref truncate text-13 leading-[18px] font-medium text-ink">{f.sku}</span>
        )}
        <Sub>{f.title}</Sub>
      </>
    ),
  },
  {
    id: 'urgency',
    header: 'Status',
    width: 140,
    cell: ({ urgency }) => (
      <StatusLabel tone={URGENCY[urgency].tone} icon={URGENCY[urgency].icon}>
        {URGENCY[urgency].label}
      </StatusLabel>
    ),
  },
  {
    id: 'cover',
    header: 'Days of cover',
    width: 120,
    align: 'right',
    cell: (f) => (
      <>
        {f.days_of_cover === null ? (
          <EmptyCell label="No sales to work it out from" />
        ) : (
          <span className="num text-13 leading-[18px] font-medium">
            {formatInt(f.days_of_cover)}
          </span>
        )}
        {f.lead_time_days !== null && f.safety_days !== null && (
          <Sub className="num">needs {formatInt(f.lead_time_days + f.safety_days)}</Sub>
        )}
      </>
    ),
  },
  {
    id: 'available',
    header: 'Available',
    width: 92,
    align: 'right',
    cell: (f) => (
      <span className={cn('num text-13', f.available < 0 && 'text-danger')}>
        {units(f.available)}
      </span>
    ),
  },
  {
    id: 'blended',
    header: 'Blended sales',
    width: 160,
    align: 'right',
    cell: (f) => (
      <>
        <span className="num text-13 leading-[18px]">{perDay(f.blended_velocity)}</span>
        <Sub className="num">weighted 7, 30, 90 days</Sub>
      </>
    ),
  },
  velocity('v7', '7 days', (f) => f.velocity_7),
  velocity('v30', '30 days', (f) => f.velocity_30),
  velocity('v90', '90 days', (f) => f.velocity_90),
  {
    id: 'point',
    header: 'Reorder point',
    width: 112,
    align: 'right',
    cell: (f) =>
      f.reorder_point === null ? (
        <EmptyCell label="No reorder point" />
      ) : (
        <span className="num text-13">{formatInt(f.reorder_point)}</span>
      ),
  },
  {
    id: 'suggest',
    header: 'Suggested order',
    width: 'minmax(208px,1fr)',
    align: 'right',
    cell: (f) => {
      if (isUnset(f))
        return canOpenSku ? (
          <Link
            to="/stock/skus/$skuId"
            params={{ skuId: f.sku_id }}
            className="text-13 font-medium text-brand-600 hover:underline"
          >
            Set lead time and safety days
          </Link>
        ) : (
          <Sub>Lead time and safety days are not set</Sub>
        );
      if (f.suggested_quantity === null || f.target_cover_days === null)
        return <EmptyCell label="No target cover days" />;
      return (
        <>
          <span className="num text-13 leading-[18px] font-semibold">
            {formatInt(f.suggested_quantity)} units
          </span>
          <Sub className="num">for {formatInt(f.target_cover_days)} days of cover</Sub>
        </>
      );
    },
  },
];

const EMPTY: Record<ForecastView, { title: string; body: string }> = {
  now: {
    title: 'Nothing needs reordering now',
    body: 'Look at Now or soon for what comes next.',
  },
  reorder: {
    title: 'Nothing needs reordering',
    body: 'Every SKU with a lead time has enough cover. Check All SKUs for the full list.',
  },
  needs_settings: {
    title: 'Every SKU that sells is set up',
    body: 'A SKU that sells but has no lead time and safety days appears here.',
  },
  all: {
    title: 'No SKUs yet',
    body: 'Add your Master SKUs in Stock & Catalogue, and their forecast appears here.',
  },
};

export function ForecastingPage() {
  return (
    <TabGate tab="forecasting">
      <Forecasting />
    </TabGate>
  );
}

function Forecasting() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/forecasting' });
  const { session, persona } = useAppState();
  const toast = useToast();
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(['v7', 'v30', 'v90']));
  const view = search.view ?? 'reorder';
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<ForecastSearch>) =>
    void navigate({
      search: (prev: ForecastSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const [qDraft, setQDraft] = useSearchDraft(search.q, (text) => {
    setSearch({ q: text });
  });
  const q = useQuery({
    queryKey: ['forecast', persona, view, search.q, page, size],
    queryFn: () => forecastApi.list({ view, q: search.q, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, q.data, () => {
    setSearch({});
  });
  const canOpenSku = session?.tabs.includes('stock-catalogue') ?? false;
  const cols = useMemo(() => columns(canOpenSku), [canOpenSku]);
  const counts = q.data?.counts;

  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      saveFile(
        await forecastApi.exportCsv({ view, q: search.q }),
        `forecast-${londonDayKey()}.csv`,
      );
    } catch {
      toast({
        title: 'The export could not be downloaded',
        description: 'Try again in a moment.',
        tone: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex h-full flex-col px-4 py-2 lg:px-6">
      <PageHeader
        title="Forecasting"
        sub={
          <span className="flex items-center gap-1.5">
            Statistical formulas only, from your own sales, without FBA orders and stock{' '}
            <SignalLabel signal="Estimate" />
          </span>
        }
        actions={
          <Button icon={<Download />} busy={exporting} onClick={() => void exportCsv()}>
            Export CSV
          </Button>
        }
      />
      <ListToolbar
        views={
          <ViewTabs<ForecastView>
            label="Forecast views"
            value={view}
            onChange={(x) => {
              setSearch({ view: x === 'reorder' ? undefined : x });
            }}
            tabs={[
              { id: 'now', label: 'Reorder now', alarm: true, count: counts?.now },
              { id: 'reorder', label: 'Now or soon', count: counts?.reorder },
              { id: 'needs_settings', label: 'Needs lead time', count: counts?.needs_settings },
              { id: 'all', label: 'All SKUs', count: counts?.all },
            ]}
          />
        }
      >
        <SearchBox
          label="Search by SKU or title"
          placeholder="SKU or title"
          value={qDraft}
          onChange={setQDraft}
          maxLength={100}
        />
        <span className="hidden text-xs text-ink-muted 2xl:inline">
          Reorder when days of cover fall below lead time plus safety days.
        </span>
        <div className="ml-auto">
          <ColumnPicker columns={cols} hidden={hidden} onChange={setHidden} />
        </div>
      </ListToolbar>
      <DataTable
        label="Forecast"
        rows={q.data?.items ?? []}
        rowId={(f) => f.sku_id}
        columns={cols}
        hidden={hidden}
        rowOffset={(page - 1) * size}
        totalRows={q.data?.total ?? 0}
        scrollKey={JSON.stringify([view, search.q, page, size])}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          <EmptyState
            {...(search.q
              ? { title: 'No SKUs match', body: 'Clear the search or pick another view.' }
              : EMPTY[view])}
          />
        }
        error={
          <ErrorState
            title="The forecast could not load"
            body="The server did not answer. Try again; if it keeps failing, check Status."
            action={{ label: 'Try again', onClick: () => void q.refetch() }}
          />
        }
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="SKUs"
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
