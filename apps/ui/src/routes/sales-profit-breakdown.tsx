import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { Channel } from '../app/types.ts';
import { useAppState } from '../app/session.tsx';
import { ChannelMark, CompanySwatch } from '../components/badges.tsx';
import { SimpleTable, Stack, Td, Tr } from '../components/Card.tsx';
import { SignalLabel } from '../kit/Badge.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { Pager } from '../kit/table/Pager.tsx';
import { cn } from '../lib/cn.ts';
import { formatInt, formatPence } from '../lib/format.ts';
import { PAGE_SIZES, pageBefore, type PageSize } from '../lib/paging.ts';
import {
  profitApi,
  type ProfitBreakdownBy,
  type ProfitBreakdownRow,
  type ProfitQuery,
} from './sales-profit-api.ts';
import { counted, percent } from './sales-profit-rules.ts';

const NOUN: Record<ProfitBreakdownBy, string> = {
  company: 'companies',
  channel_account: 'channel accounts',
  sku: 'Master SKUs',
  cluster: 'clusters',
};

const isChannel = (provider: string): provider is Channel =>
  provider === 'amazon' || provider === 'ebay' || provider === 'website';

/**
 * PRF-3, PRF-4, EBAY-11: money and margin in the order the server gives. Nothing here compares
 * channels any other way: no share, no rank, no chart.
 */
export function ProfitBreakdown({
  query: q,
  by,
  page,
  size,
  onPage,
  onSize,
}: {
  query: ProfitQuery;
  by: ProfitBreakdownBy;
  page: number;
  size: PageSize;
  onPage: (page: number) => void;
  onSize: (size: PageSize) => void;
}) {
  const { persona } = useAppState();
  const list = useQuery({
    queryKey: ['sales-profit', 'breakdown', persona, q, by, page, size],
    queryFn: () => profitApi.breakdown({ ...q, by, page, limit: size }),
    // The rows of another breakdown would stand under the wrong heading.
    placeholderData: (old, last) => (last?.queryKey[4] === by ? keepPreviousData(old) : undefined),
  });
  const d = list.data;

  // The page is past the end, for example after the period changed: show the last one.
  const past = d !== undefined && !list.isPlaceholderData && d.items.length === 0 && page > 1;
  const total = d?.total ?? 0;
  useEffect(() => {
    if (past) onPage(pageBefore(page, size, total));
  }, [past, page, size, total, onPage]);

  if (list.isError)
    return (
      <ErrorState
        title="The breakdown could not load"
        body="The server did not answer. Try again; if it keeps failing, check Status."
        action={{ label: 'Try again', onClick: () => void list.refetch() }}
      />
    );
  if (!d || past) return <div aria-busy className="h-60" />;
  if (total === 0)
    return (
      <EmptyState
        title="No sales or costs in this period"
        body="Choose a longer period above, or another company in the switcher."
      />
    );
  return (
    <>
      <div
        role="region"
        aria-label="Profit breakdown"
        tabIndex={0}
        className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-600"
      >
        <SimpleTable
          label="Profit breakdown"
          className={cn('overflow-x-visible!', list.isPlaceholderData && 'opacity-60')}
          head={[
            { label: 'Name' },
            ...(by === 'sku' ? [{ label: 'Units', align: 'right' as const }] : []),
            { label: 'Gross sales', align: 'right' },
            { label: 'Fees', align: 'right' },
            { label: 'Ad spend', align: 'right' },
            { label: 'COGS', align: 'right' },
            { label: 'Labels', align: 'right' },
            { label: 'Contribution', align: 'right' },
            ...(by === 'cluster' ? [] : [{ label: 'Margin', align: 'right' as const }]),
          ]}
        >
          {d.items.map((r) => (
            <Row key={r.id ?? 'rest'} r={r} by={by} compare={q.compare} />
          ))}
        </SimpleTable>
      </div>
      {total > PAGE_SIZES[0] && (
        <div className="border-t border-divider px-5 pb-3">
          <Pager
            page={page}
            size={size}
            total={total}
            totalCapped={d.totalCapped}
            noun={NOUN[by]}
            onPage={onPage}
            onSize={onSize}
          />
        </div>
      )}
    </>
  );
}

function Row({
  r,
  by,
  compare,
}: {
  r: ProfitBreakdownRow;
  by: ProfitBreakdownBy;
  compare: ProfitQuery['compare'];
}) {
  const { figures: f } = r;
  return (
    <Tr>
      <Td className="max-w-[320px]">
        <Name r={r} by={by} />
      </Td>
      {by === 'sku' && <Td align="right">{formatInt(r.units ?? 0)}</Td>}
      <Td align="right">{formatPence(f.gross_sales_pence)}</Td>
      <Td align="right">{formatPence(f.channel_fees_pence)}</Td>
      <Td align="right">
        {f.ad_spend_pence === null ? (
          <span className="text-xs whitespace-nowrap text-ink-muted">Not connected</span>
        ) : (
          formatPence(f.ad_spend_pence)
        )}
      </Td>
      <Td align="right">{formatPence(f.cogs_pence)}</Td>
      <Td align="right">{formatPence(f.label_cost_pence)}</Td>
      <Td align="right">
        <Stack
          value={
            <span className={cn('font-medium', f.contribution_profit_pence < 0 && 'text-danger')}>
              {formatPence(f.contribution_profit_pence)}
            </span>
          }
          sub={`${formatPence(r.before_contribution_profit_pence)} ${
            compare === 'previous' ? 'before' : 'last year'
          }`}
        />
      </Td>
      {by !== 'cluster' && <Td align="right">{percent(f.margin_bp)}</Td>}
    </Tr>
  );
}

function Name({ r, by }: { r: ProfitBreakdownRow; by: ProfitBreakdownBy }) {
  const { company } = useAppState();
  const accounts =
    r.channel_accounts === null
      ? undefined
      : counted(r.channel_accounts, 'channel account', 'channel accounts');
  if (r.id === null)
    return (
      <Stack
        value={by === 'sku' ? 'Not linked to a SKU' : 'Not in a cluster'}
        sub={by === 'sku' ? 'Unmapped items, and fees that belong to no order' : accounts}
      />
    );
  const co = by === 'company' ? company(r.id) : undefined;
  const sub =
    r.title ?? (r.company_id === null ? accounts : (company(r.company_id)?.tradingName ?? ''));
  return (
    <span className="flex min-w-0 items-center gap-2">
      {r.provider !== null && isChannel(r.provider) && (
        <span className="inline-grid shrink-0 grid-cols-[18px] [&>span:last-child]:sr-only">
          <ChannelMark channel={r.provider} />
        </span>
      )}
      {co && <CompanySwatch company={co} />}
      <Stack value={<span className={cn(by === 'sku' && 'ref')}>{r.name}</span>} sub={sub} />
      {r.allocated && (
        <span className="shrink-0">
          <SignalLabel
            signal="Allocated estimate"
            title="An order's fees and label cost are shared over its items by net sales"
          />
        </span>
      )}
    </span>
  );
}
