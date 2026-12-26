import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Clock, OctagonAlert, Undo2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  ebayServiceApi,
  type EbayFeedback,
  type EbayFeedbackCounts,
  type EbayFeedbackRating,
  type Paged,
} from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { CompanySwatch } from '../../components/badges.tsx';
import { DataAge } from '../../components/DataAge.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog, Sheet } from '../../kit/Dialog.tsx';
import { Field, TextArea } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { EmptyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDate, formatDateTime, formatInt } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import { useToast } from '../../kit/Toast.tsx';
import { InlineError } from '../catalogue/parts.tsx';
import { useFirstPageWhenEmpty } from '../finance/parts.tsx';
import { OrderRef } from '../health/feedback.tsx';
import { NoEbayAccount } from './ebay-messages.tsx';
import {
  FEEDBACK_REPLY_MAX,
  lateReply,
  lengthOf,
  noComment,
  replyRefusal,
  textError,
} from './ebay-rules.ts';
import { ClearText } from './clear-text.tsx';
import { ServiceShell } from './parts.tsx';

export interface EbayFeedbackSearch {
  account?: string | undefined;
  rating?: EbayFeedbackRating | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/customer-service/ebay-feedback');

/** CS-3: eBay's rating counts and every feedback of the last 12 months. eBay only (HLT-3). */
export function EbayFeedbackPage() {
  return (
    <ServiceShell list>
      <FeedbackList />
    </ServiceShell>
  );
}

function FeedbackList() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/customer-service/ebay-feedback' });
  const { session, persona, companyId } = useAppState();
  const [open, setOpen] = useState<EbayFeedback>();
  const accounts = (session?.channelAccounts ?? []).filter(
    (a) => a.channel === 'ebay' && (companyId === 'all' || a.companyId === companyId),
  );
  // An account of another company than the one chosen above is no filter: the list shows all.
  const account = accounts.find((a) => a.id === search.account)?.id;
  const setSearch = (patch: Partial<EbayFeedbackSearch>) =>
    void navigate({
      search: (prev: EbayFeedbackSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const company = companyId === 'all' ? undefined : companyId;
  const filter = { company_id: company, channel_account_id: account, rating: search.rating };
  const q = useQuery({
    queryKey: ['ebay-feedback', filter, persona, page, size],
    queryFn: () => ebayServiceApi.feedback({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
    // While a reply is on its way, look once a minute whether eBay has it. The list is no logged read.
    refetchInterval: (query) =>
      query.state.data?.items.some((f) => f.reply?.state === 'sending') ? 60_000 : false,
  });
  const counts = useQuery({
    queryKey: ['ebay-feedback-counts', persona, companyId],
    queryFn: () => ebayServiceApi.feedbackCounts(company),
    enabled: !!session,
  });
  const shownCounts = counts.data?.filter((c) => !account || c.channel_account_id === account);
  const total = q.data?.total ?? 0;
  useFirstPageWhenEmpty(page, q.data, () => {
    setSearch({});
  });
  const names = useMemo(
    () => new Map((session?.channelAccounts ?? []).map((a) => [a.id, a.name])),
    [session],
  );
  const columns = useMemo<Array<DataColumn<EbayFeedback>>>(
    () => [
      {
        id: 'rating',
        header: 'Rating',
        width: 120,
        cell: (f) => <EbayRating rating={f.rating} />,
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
        id: 'item',
        header: 'Item and order',
        width: 260,
        cell: (f) => (
          <>
            <span className="truncate text-13 leading-[18px]" title={f.item_title ?? undefined}>
              {f.item_title ?? <span className="text-ink-muted">Listing ended</span>}
            </span>
            {f.order && (
              <Sub>
                <OrderRef f={{ order_id: f.order.id, order_ref: f.order.order_ref }} />
              </Sub>
            )}
          </>
        ),
      },
      {
        id: 'buyer',
        header: 'Buyer and account',
        width: 200,
        cell: (f) => (
          <>
            <span className="ref truncate text-13 leading-[18px]">
              {f.buyer_masked ?? <EmptyCell label="Buyer not shown" />}
            </span>
            <Sub>{names.get(f.channel_account_id) ?? 'eBay account'}</Sub>
          </>
        ),
      },
      {
        id: 'left',
        header: 'Left on',
        width: 110,
        cell: (f) => <span className="num text-13">{formatDate(f.left_at)}</span>,
      },
      {
        id: 'reply',
        header: 'Your reply',
        width: 150,
        cell: (f) => (
          <ReplyCell
            f={f}
            onOpen={() => {
              setOpen(f);
            }}
          />
        ),
      },
    ],
    [names],
  );
  const filtered = search.rating !== undefined || account !== undefined;
  const waiting =
    shownCounts !== undefined &&
    shownCounts.length > 0 &&
    shownCounts.every((c) => c.updated_at === null);
  // The panel follows the list, so a reply that eBay confirms meanwhile shows there too.
  const current = open && (q.data?.items.find((f) => f.id === open.id) ?? open);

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
          <ViewTabs<EbayFeedbackRating | 'all'>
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
              { id: 'withdrawn', label: 'Withdrawn' },
            ]}
          />
        }
      >
        {accounts.length > 1 && (
          <div className="ml-auto w-60 shrink-0">
            <Select
              label="eBay account"
              options={[
                { value: 'all', label: 'All eBay accounts' },
                ...accounts.map((a) => ({ value: a.id, label: a.name })),
              ]}
              value={account ?? 'all'}
              onChange={(v) => {
                setSearch({ account: v === null || v === 'all' ? undefined : v });
              }}
            />
          </div>
        )}
      </ListToolbar>
      {accounts.length > 0 && (
        <Counts
          rows={shownCounts}
          failed={counts.isError}
          accounts={account === undefined ? accounts.length : 1}
        />
      )}
      <DataTable
        label="eBay feedback"
        rows={q.data?.items ?? []}
        rowId={(f) => f.id}
        columns={columns}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([filter, page, size])}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          accounts.length === 0 ? (
            <NoEbayAccount what="Ratings and comments from eBay buyers" />
          ) : waiting ? (
            <EmptyState
              title="The first read is on its way"
              body="OmniBridge is fetching the last 12 months of feedback from eBay. It appears here in a few minutes."
            />
          ) : filtered ? (
            <EmptyState
              title="No feedback matches"
              body="Nothing in the last 12 months has this rating and account."
              action={{
                label: 'Show all feedback',
                onClick: () => {
                  setSearch({ rating: undefined, account: undefined });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No eBay feedback yet"
              body="Each rating appears here once a buyer leaves one. Nothing needs a reply right now."
            />
          )
        }
        error={
          <ErrorState
            title="eBay feedback could not load"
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
        open={current !== undefined}
        onOpenChange={(v) => {
          if (!v) setOpen(undefined);
        }}
        title="eBay feedback"
      >
        {current && (
          <FeedbackDetail
            key={current.id}
            f={current}
            account={names.get(current.channel_account_id) ?? 'eBay account'}
            onChanged={setOpen}
          />
        )}
      </Sheet>
    </>
  );
}

/** A withdrawn one is grey: it counts for nothing, and its comment stays. */
export function EbayRating({ rating }: { rating: EbayFeedbackRating }) {
  switch (rating) {
    case 'positive':
      return <StatusLabel tone="success">Positive</StatusLabel>;
    case 'neutral':
      return <StatusLabel tone="warning">Neutral</StatusLabel>;
    case 'negative':
      return <StatusLabel tone="danger">Negative</StatusLabel>;
    case 'withdrawn':
      return (
        <StatusLabel tone="neutral" icon={Undo2}>
          <span className="text-ink-muted">Withdrawn</span>
        </StatusLabel>
      );
  }
}

function ReplyCell({ f, onOpen }: { f: EbayFeedback; onOpen: () => void }) {
  if (f.reply?.state === 'sending')
    return (
      <StatusLabel tone="neutral" icon={Clock}>
        On its way
      </StatusLabel>
    );
  if (f.reply?.state === 'failed')
    return (
      <button onClick={onOpen} className="text-left hover:underline">
        <StatusLabel tone="danger">Not confirmed</StatusLabel>
      </button>
    );
  if (f.reply) return <StatusLabel tone="success">Replied</StatusLabel>;
  return f.can_reply ? (
    <span>
      <Button size="sm" onClick={onOpen}>
        Reply
      </Button>
    </span>
  ) : (
    <EmptyCell label="No reply possible" />
  );
}

/* ---------- eBay's own counts ---------- */

const PERIODS = [
  { key: '30d', label: '30 days' },
  { key: '6m', label: '6 months' },
  { key: '12m', label: '12 months' },
] as const;
const RATINGS = [
  { key: 'positive', label: 'Positive' },
  { key: 'neutral', label: 'Neutral' },
  { key: 'negative', label: 'Negative' },
] as const;

/** One line for each account. Counts eBay has not given yet are a dash, never 0. */
export function Counts({
  rows,
  failed,
  accounts,
}: {
  rows: EbayFeedbackCounts[] | undefined;
  failed: boolean;
  /** How many lines to keep room for while they load, so the list below does not move. */
  accounts: number;
}) {
  const { session, company } = useAppState();
  if (failed)
    return (
      <p className="shrink-0 pb-2 text-13 text-ink-muted">
        eBay&apos;s counts could not load. The list below still works.
      </p>
    );
  const lines: Array<EbayFeedbackCounts | undefined> =
    rows ?? Array.from({ length: accounts }, () => undefined);
  const edge = 'border-l border-divider';
  return (
    <div
      role="region"
      aria-label="eBay feedback counts"
      tabIndex={0}
      className="mb-2 max-h-[34vh] shrink-0 overflow-auto rounded-card border border-border bg-card shadow-card"
    >
      <table
        aria-label="eBay feedback counts"
        aria-busy={rows === undefined}
        className="w-full min-w-[860px] border-collapse text-13"
      >
        <thead className="text-xs text-ink-muted">
          <tr className="h-7">
            <th scope="col" rowSpan={2} className="px-5 text-left font-medium">
              eBay&apos;s own counts
            </th>
            {PERIODS.map((p) => (
              <th
                key={p.key}
                scope="colgroup"
                colSpan={3}
                className={cn('pt-1 text-center font-medium text-ink', edge)}
              >
                {p.label}
              </th>
            ))}
            <th scope="col" rowSpan={2} className={cn('px-5 text-right font-medium', edge)}>
              Read
            </th>
          </tr>
          <tr className="h-7">
            {PERIODS.map((p) =>
              RATINGS.map((r) => (
                <th
                  key={`${p.key}-${r.key}`}
                  scope="col"
                  className={cn('px-3 pb-1 text-right font-medium', r.key === 'positive' && edge)}
                >
                  {r.label}
                </th>
              )),
            )}
          </tr>
        </thead>
        <tbody>
          {lines.map((c, i) => {
            const account = session?.channelAccounts.find((a) => a.id === c?.channel_account_id);
            const owner = c && company(c.company_id);
            return (
              <tr
                key={c?.channel_account_id ?? `line-${String(i)}`}
                className="h-10 border-t border-divider"
              >
                <th scope="row" className="px-5 text-left font-medium whitespace-nowrap">
                  {c && (
                    <span className="flex items-center gap-2">
                      {owner && <CompanySwatch company={owner} />}
                      {account?.name ?? 'eBay account'}
                    </span>
                  )}
                </th>
                {PERIODS.map((p) => {
                  const counts = c?.periods.find((x) => x.period === p.key);
                  return RATINGS.map((r) => (
                    <td
                      key={`${p.key}-${r.key}`}
                      className={cn('num px-3 text-right', r.key === 'positive' && edge)}
                    >
                      {counts ? (
                        <span className={cn(counts[r.key] === 0 && 'text-ink-muted')}>
                          {formatInt(counts[r.key])}
                        </span>
                      ) : (
                        c && <EmptyCell label="Not read yet" />
                      )}
                    </td>
                  ));
                })}
                <td className={cn('px-5 text-right whitespace-nowrap', edge)}>
                  {c &&
                    (c.updated_at === null ? (
                      <span className="text-xs text-ink-muted">Not read yet</span>
                    ) : (
                      <DataAge at={c.updated_at} />
                    ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ---------- one feedback, and the reply ---------- */

export function FeedbackDetail({
  f,
  account,
  onChanged,
}: {
  f: EbayFeedback;
  account: string;
  onChanged: (f: EbayFeedback) => void;
}) {
  return (
    <>
      <EbayRating rating={f.rating} />
      <p className="mt-3 mb-4 text-sm [overflow-wrap:anywhere] whitespace-pre-line">
        {f.comment ?? <span className="text-ink-muted">{noComment(f)}</span>}
      </p>
      <ClearText feedback={f} onChanged={onChanged} />
      {f.comment === null && (
        <p className="-mt-2 mb-4 text-13 text-ink-muted">
          {f.comment_removed
            ? 'Deleted for good after a deletion request, with any reply. The rating stays, and it takes no reply.'
            : 'The buyer left only a rating.'}
        </p>
      )}
      {f.rating === 'withdrawn' && (
        <p className="-mt-2 mb-4 text-13 text-ink-muted">
          {f.comment === null
            ? 'Taken back on eBay. It no longer counts.'
            : 'Taken back on eBay. It no longer counts, and its comment is kept here.'}
        </p>
      )}
      <dl className="border-t border-divider">
        <DetailRow label="Left on">
          <span className="num">{formatDateTime(f.left_at)}</span>
        </DetailRow>
        <DetailRow label="Buyer">
          <span className="ref">{f.buyer_masked ?? 'Not shown'}</span>
        </DetailRow>
        <DetailRow label="Item">{f.item_title ?? 'The listing ended'}</DetailRow>
        {f.order && (
          <DetailRow label="Order">
            <OrderRef f={{ order_id: f.order.id, order_ref: f.order.order_ref }} />
          </DetailRow>
        )}
        <DetailRow label="Account">{account}</DetailRow>
      </dl>
      {f.reply && <YourReply reply={f.reply} />}
      {!f.comment_removed && f.can_reply && <ReplyForm f={f} onChanged={onChanged} />}
    </>
  );
}

function YourReply({ reply }: { reply: NonNullable<EbayFeedback['reply']> }) {
  return (
    <section aria-label="Your reply" className="mt-5 border-t border-border pt-4">
      <h3 className="text-13 font-semibold">Your reply</h3>
      <p className="mt-1.5 [overflow-wrap:anywhere] whitespace-pre-line">{reply.text}</p>
      <p className="num mt-1.5 text-xs text-ink-muted">
        {reply.by ?? 'Written on eBay'}
        {reply.at !== null && `, ${formatDateTime(reply.at)}`}
      </p>
      {reply.state === 'sending' && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-muted">
          <Clock className="size-3.5" aria-hidden /> On its way to eBay
        </p>
      )}
      {reply.state === 'failed' && (
        <p className="mt-2 flex items-start gap-1.5 text-13">
          <OctagonAlert className="mt-px size-4 shrink-0 text-danger" aria-hidden />
          <span>
            <span className="font-medium">Not confirmed by eBay.</span> Check this feedback on eBay
            before you write the reply again.
          </span>
        </p>
      )}
    </section>
  );
}

function ReplyForm({ f, onChanged }: { f: EbayFeedback; onChanged: (f: EbayFeedback) => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState<string>();
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const toast = useToast();
  const { busy, error, setError, run } = useWrite<EbayFeedback>(
    () => undefined,
    (r) => {
      void qc.invalidateQueries({ queryKey: ['ebay-feedback'] });
      if (!r?.ok) toast(lateReply(r));
    },
  );
  const over = lengthOf(text) > FEEDBACK_REPLY_MAX;
  const post = () =>
    run(
      () => ebayServiceApi.replyFeedback(f.id, text.trim()),
      'The server did not answer, so the reply may be on its way. Reload the page before you try again.',
      (r) => {
        if (r.status === 409) {
          void qc.invalidateQueries({ queryKey: ['ebay-feedback'] });
          return 'This feedback already has a reply, so this one was not sent again. The list is being read again.';
        }
        if (!r.ok) return replyRefusal(r);
        const next = r.body as EbayFeedback;
        qc.setQueriesData<Paged<EbayFeedback>>(
          { queryKey: ['ebay-feedback'] },
          (old) => old && { ...old, items: old.items.map((x) => (x.id === next.id ? next : x)) },
        );
        onChanged(next);
        return undefined;
      },
    );
  return (
    <form
      noValidate
      className="mt-5 border-t border-border pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        const bad = textError(text, FEEDBACK_REPLY_MAX, 'Write a reply first.');
        setWrong(bad);
        if (bad === undefined) setAsking(true);
        else box.current?.focus();
      }}
    >
      <Field
        label="Reply in public"
        hint="Everyone on eBay can read it. eBay takes one reply, and it cannot be changed later."
        error={over ? textError(text, FEEDBACK_REPLY_MAX, '') : wrong}
      >
        <TextArea
          ref={box}
          value={text}
          rows={4}
          readOnly={busy}
          onChange={(v) => {
            setText(v);
            setWrong(undefined);
            setError(undefined);
          }}
        />
      </Field>
      {error !== undefined && (
        <div className="pt-2">
          <InlineError>{error}</InlineError>
        </div>
      )}
      <div className="mt-3 flex items-center justify-end gap-3">
        <span className={cn('num text-xs', over ? 'font-medium text-danger' : 'text-ink-muted')}>
          {formatInt(lengthOf(text))} / {formatInt(FEEDBACK_REPLY_MAX)}
        </span>
        <Button type="submit" variant="primary" busy={busy} disabled={over}>
          Reply…
        </Button>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Post this reply on eBay?"
        description={
          <>
            It is public, and it cannot be changed or deleted later.
            <span className="mt-3 block max-h-40 overflow-y-auto border-l-2 border-border pl-3 [overflow-wrap:anywhere] whitespace-pre-line text-ink">
              {text.trim()}
            </span>
          </>
        }
        confirmLabel="Post reply"
        onConfirm={() => void post()}
      />
    </form>
  );
}
