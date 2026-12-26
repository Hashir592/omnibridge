import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { amazonHealthApi, type AmazonFeedback, type FeedbackRating } from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { Stars } from '../../components/Stars.tsx';
import { Sheet } from '../../kit/Dialog.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import type { PageSize } from '../../lib/paging.ts';
import { useFirstPageWhenEmpty } from '../finance/parts.tsx';
import { OrderRef, RatingMark, SELLER_CENTRAL } from '../health/feedback.tsx';
import { noComment } from '../health/rules.ts';
import { ClearText } from './clear-text.tsx';
import { ServiceShell } from './parts.tsx';

export interface AmazonFeedbackSearch {
  account?: string | undefined;
  rating?: FeedbackRating | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/customer-service/amazon-feedback');

/** CS-4: every Amazon feedback of the last 12 months, newest first. Display only, Amazon only. */
export function AmazonFeedbackPage() {
  return (
    <ServiceShell list>
      <FeedbackList />
    </ServiceShell>
  );
}

function FeedbackList() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/customer-service/amazon-feedback' });
  const { session, persona, companyId } = useAppState();
  const [open, setOpen] = useState<AmazonFeedback>();
  const accounts = (session?.channelAccounts ?? []).filter(
    (a) => a.channel === 'amazon' && (companyId === 'all' || a.companyId === companyId),
  );
  // An account of another company than the one chosen above is no filter: the list shows all.
  const account = accounts.find((a) => a.id === search.account)?.id;
  const setSearch = (patch: Partial<AmazonFeedbackSearch>) =>
    void navigate({
      search: (prev: AmazonFeedbackSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const filter = {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: account,
    rating: search.rating,
  };
  const q = useQuery({
    queryKey: ['amazon-feedback', filter, persona, page, size],
    queryFn: () => amazonHealthApi.feedback({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  const total = q.data?.total ?? 0;
  useFirstPageWhenEmpty(page, q.data, () => {
    setSearch({});
  });
  const names = useMemo(
    () => new Map((session?.channelAccounts ?? []).map((a) => [a.id, a.name])),
    [session],
  );
  const columns = useMemo<Array<DataColumn<AmazonFeedback>>>(
    () => [
      {
        id: 'rating',
        header: 'Rating',
        width: 120,
        cell: (f) => (
          <>
            <Stars value={f.stars} />
            <RatingMark stars={f.stars} />
          </>
        ),
      },
      {
        id: 'comment',
        header: 'Comment',
        width: 'minmax(280px,1fr)',
        // Two lines at most in a row; the whole comment opens in the side panel.
        cell: (f) => (
          <button
            onClick={() => {
              setOpen(f);
            }}
            className="line-clamp-2 text-left text-13 leading-[18px] whitespace-normal hover:text-brand-600 hover:underline"
          >
            {f.comment ?? <span className="text-ink-muted">{noComment(f)}</span>}
          </button>
        ),
      },
      {
        id: 'order',
        header: 'Order and account',
        width: 230,
        cell: (f) => (
          <>
            <span className="truncate text-13 leading-[18px]">
              <OrderRef f={f} />
            </span>
            <Sub>{names.get(f.channel_account_id) ?? 'Amazon account'}</Sub>
          </>
        ),
      },
      {
        id: 'left',
        header: 'Left on',
        width: 110,
        cell: (f) => <span className="num text-13">{formatUkDate(f.left_on)}</span>,
      },
    ],
    [names],
  );
  const filtered = search.rating !== undefined || account !== undefined;

  return (
    <>
      <ListToolbar
        phoneChips={
          account
            ? [
                {
                  key: 'account',
                  label: accounts.find((a) => a.id === account)?.name ?? 'One account',
                  onRemove: () => {
                    setSearch({ account: undefined });
                  },
                },
              ]
            : []
        }
        views={
          <ViewTabs<FeedbackRating | 'all'>
            label="Rating"
            value={search.rating ?? 'all'}
            onChange={(v) => {
              setSearch({ rating: v === 'all' ? undefined : v });
            }}
            tabs={[
              { id: 'all', label: 'All' },
              { id: 'positive', label: 'Positive' },
              { id: 'neutral', label: 'Neutral' },
              { id: 'negative', label: 'Negative' },
            ]}
          />
        }
      >
        {accounts.length > 1 && (
          <div className="w-60 shrink-0">
            <Select
              label="Amazon account"
              options={[
                { value: 'all', label: 'All Amazon accounts' },
                ...accounts.map((a) => ({ value: a.id, label: a.name })),
              ]}
              value={account ?? 'all'}
              onChange={(v) => {
                setSearch({ account: v === null || v === 'all' ? undefined : v });
              }}
            />
          </div>
        )}
        <span className="ml-auto text-xs text-ink-muted">{SELLER_CENTRAL}</span>
      </ListToolbar>
      <DataTable
        label="Amazon feedback"
        rows={q.data?.items ?? []}
        rowId={(f) => f.id}
        columns={columns}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([filter, page, size])}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="No feedback matches"
              body={
                search.rating === 'positive'
                  ? "Amazon's report may leave out 4 and 5 star ratings. Seller Central shows them all."
                  : 'Nothing in the last 12 months has this rating and account.'
              }
              action={{
                label: 'Show all feedback',
                onClick: () => {
                  setSearch({ rating: undefined, account: undefined });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No Amazon feedback yet"
              body="Neutral and negative ratings of each Amazon account appear here once Amazon's daily report has them."
            />
          )
        }
        error={
          <ErrorState
            title="Amazon feedback could not load"
            body="The server did not answer. Try again in a few minutes."
            action={{ label: 'Try again', onClick: () => void q.refetch() }}
          />
        }
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={total}
        totalCapped={q.data?.totalCapped ?? false}
        noun="ratings"
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />
      <Sheet
        open={open !== undefined}
        onOpenChange={(v) => {
          if (!v) setOpen(undefined);
        }}
        title="Amazon feedback"
        description={SELLER_CENTRAL}
      >
        {open && (
          <>
            <div className="flex items-center gap-3">
              <Stars value={open.stars} size="lg" />
              <RatingMark stars={open.stars} />
            </div>
            <p className="mt-3 mb-4 text-sm [overflow-wrap:anywhere] whitespace-pre-line">
              {open.comment ?? <span className="text-ink-muted">{noComment(open)}</span>}
            </p>
            <ClearText key={open.id} feedback={open} onChanged={setOpen} />
            <dl className="border-t border-divider">
              <DetailRow label="Left on">
                <span className="num">{formatUkDate(open.left_on)}</span>
              </DetailRow>
              <DetailRow label="Order">
                <OrderRef f={open} />
              </DetailRow>
              <DetailRow label="Account">
                {names.get(open.channel_account_id) ?? 'Amazon account'}
              </DetailRow>
            </dl>
          </>
        )}
      </Sheet>
    </>
  );
}
