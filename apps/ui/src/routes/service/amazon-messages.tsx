import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { CircleCheck, Clock, Eye, Mail, MailOpen, Send } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Card } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Field } from '../../kit/Field.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDate, formatDateTime, formatWhen } from '../../lib/format.ts';
import { mockApi } from '../../mocks/api.ts';
import { ServiceShell } from './parts.tsx';

export interface AmazonMessagesSearch {
  view?: 'unread' | 'done' | undefined;
  /** C6: which Amazon account's inbox. */
  amz?: string | undefined;
  c?: string | undefined;
}

const route = getRouteApi('/customer-service/amazon-messages');

/** MOCK-UP, in development only until T-1803: Amazon buyer messages (CS-6). */
export function AmazonMessagesPage() {
  return (
    <ServiceShell>
      <AmazonMessages />
    </ServiceShell>
  );
}

function useCsSearch() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/customer-service/amazon-messages' });
  const set = (patch: Partial<AmazonMessagesSearch>) =>
    void navigate({
      search: (prev: AmazonMessagesSearch) => ({ ...prev, ...patch }),
      replace: true,
    });
  return { search, set };
}

/* ---------- thread actions: read, unread, done ---------- */

/** Threads the user marked unread in this visit, so opening them does not mark them read again. */
const markedUnread = new Set<string>();

function ThreadActions({
  id,
  unread,
  state,
}: {
  id: string;
  unread: boolean;
  state: 'open' | 'done';
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const act = async (patch: { unread?: boolean; state?: 'open' | 'done' }, done?: string) => {
    setBusy(true);
    const r = await mockApi.patchAmazonConversation(id, patch);
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'That did not save. Try again.', tone: 'error' });
      return;
    }
    if (patch.unread === true) markedUnread.add(id);
    if (patch.unread === false) markedUnread.delete(id);
    await Promise.all(
      ['amazon-inbox', 'amazon-thread'].map((k) => qc.invalidateQueries({ queryKey: [k] })),
    );
    if (done) toast({ title: done, tone: 'success' });
  };
  // Opening a thread marks it read (CS-6), unless the user just marked it unread.
  useEffect(() => {
    if (unread && !markedUnread.has(id)) void act({ unread: false });
  }, [id, unread]);

  const closed = state !== 'open';
  return (
    <div className="ml-auto flex gap-1.5">
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        icon={unread ? <MailOpen /> : <Mail />}
        onClick={() => void act({ unread: !unread }, unread ? 'Marked read' : 'Marked unread')}
      >
        {unread ? 'Mark read' : 'Mark unread'}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        icon={<CircleCheck />}
        onClick={() =>
          void act(
            { state: closed ? 'open' : 'done' },
            closed ? 'Moved to the inbox' : 'Marked done',
          )
        }
      >
        {closed ? 'Move to inbox' : 'Mark done'}
      </Button>
    </div>
  );
}

/* ---------- Amazon buyer messages (client change C6, CS-6) ---------- */

const REPLY_LIMIT = 4000;

/** "Reply due in 5 h", from Amazon's 24-hour reply expectation. */
function ReplyDue({ at }: { at: string }) {
  const ms = Date.parse(at) - Date.now();
  const hours = Math.floor(ms / 3_600_000);
  if (ms <= 0)
    return (
      <StatusLabel tone="danger" icon={Clock}>
        Reply overdue
      </StatusLabel>
    );
  return (
    <StatusLabel tone={hours <= 6 ? 'warning' : 'neutral'} icon={Clock}>
      {hours < 1 ? 'Reply due in under 1 h' : `Reply due in ${String(hours)} h`}
    </StatusLabel>
  );
}

function AmazonMessages() {
  const { search, set } = useCsSearch();
  const { session, persona, companyId } = useAppState();
  const view = search.view === 'unread' || search.view === 'done' ? search.view : 'open';
  const q = useQuery({
    queryKey: ['amazon-inbox', persona, companyId, search.amz, view],
    // Keep what is on screen while the next answer loads, so an action never flashes empty.
    placeholderData: keepPreviousData,
    queryFn: () => mockApi.amazonInbox({ company: companyId, account: search.amz, view }),
    enabled: !!session,
  });
  const d = q.data;
  const items = d?.items ?? [];
  const selected = items.find((c) => c.id === search.c) ?? items[0];
  const name = (id: string) => session?.channelAccounts.find((a) => a.id === id)?.name ?? id;

  if (q.isError)
    return (
      <Card>
        <ErrorState
          title="Amazon messages could not load"
          body="The server did not answer. Try again; if it keeps failing, check Status."
          action={{ label: 'Try again', onClick: () => void q.refetch() }}
        />
      </Card>
    );
  if (d && d.accounts.length === 0)
    return (
      <Card>
        <EmptyState
          title="No Amazon accounts for this company"
          body="Buyer messages are read per Amazon account. Connect one in Connections, then set up Buyer messages there."
        />
      </Card>
    );

  return (
    <div className="flex flex-col gap-3">
      {d && d.accounts.length > 1 && (
        <ViewTabs
          label="Amazon account"
          value={d.account}
          onChange={(v) => {
            set({ amz: v, c: undefined });
          }}
          tabs={d.accounts.map((a) => ({
            id: a.channelAccountId,
            label: name(a.channelAccountId),
            count: a.unread,
          }))}
        />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <ViewTabs<'open' | 'unread' | 'done'>
          label="Message views"
          value={view}
          onChange={(v) => {
            set({ view: v === 'open' ? undefined : v, c: undefined });
          }}
          tabs={[
            { id: 'open', label: 'Inbox', count: d?.counts.open },
            { id: 'unread', label: 'Unread', count: d?.counts.unread },
            { id: 'done', label: 'Done', count: d?.counts.done },
          ]}
        />
        <span className="ml-auto text-xs text-ink-muted">
          Kept apart from eBay. Amazon expects a reply within 24 hours.
        </span>
      </div>
      <Card className="grid min-h-[600px] overflow-hidden lg:grid-cols-[360px_minmax(0,1fr)]">
        <div className="border-b border-divider lg:border-r lg:border-b-0">
          {!d ? (
            <div aria-busy className="h-64" />
          ) : items.length === 0 ? (
            <EmptyState
              title={view === 'done' ? 'Nothing marked done yet' : 'No buyer messages here'}
              body="Amazon copies each buyer message here within a few minutes of it being sent."
            />
          ) : (
            <ul aria-label="Amazon conversations" className="max-h-[600px] overflow-y-auto">
              {items.map((c) => {
                const active = c.id === selected?.id;
                return (
                  <li key={c.id} className="border-b border-divider last:border-0">
                    <button
                      onClick={() => {
                        set({ c: c.id });
                      }}
                      aria-current={active ? 'true' : undefined}
                      className={cn(
                        'flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-hover',
                        active && 'bg-selected hover:bg-selected',
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span
                            className={cn(
                              'truncate text-13',
                              c.unread > 0 ? 'font-semibold' : 'font-medium',
                            )}
                          >
                            {c.topic}
                          </span>
                          <span className="num ml-auto shrink-0 text-xs text-ink-muted">
                            {formatWhen(c.lastAt)}
                          </span>
                        </span>
                        <span className="ref mt-0.5 block truncate text-xs text-ink-muted">
                          {c.order ? `Order ${c.order.ref}` : 'No order named'}
                        </span>
                        {c.replyDueAt && (
                          <span className="mt-1 block">
                            <ReplyDue at={c.replyDueAt} />
                          </span>
                        )}
                      </span>
                      {c.unread > 0 && (
                        <span
                          className="num mt-0.5 rounded-full bg-side px-1.5 text-[11px] leading-[18px] font-medium text-white"
                          aria-label={`${String(c.unread)} unread`}
                        >
                          {c.unread}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {selected ? <AmazonThreadView id={selected.id} /> : <div className="hidden lg:block" />}
      </Card>
    </div>
  );
}

function AmazonThreadView({ id }: { id: string }) {
  const { session, persona } = useAppState();
  const toast = useToast();
  const [reply, setReply] = useState('');
  const [error, setError] = useState<string>();
  useEffect(() => {
    setReply('');
    setError(undefined);
  }, [id]);
  const q = useQuery({
    queryKey: ['amazon-thread', id, persona],
    queryFn: () => mockApi.amazonThread(id),
    enabled: !!session,
    gcTime: 0, // holds buyer PII: drop it from memory as soon as the thread closes
  });
  const t = q.data;
  if (!t) return <div aria-busy className="h-64" />;
  const c = t.conversation;
  const over = reply.length > REPLY_LIMIT;

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-start gap-3 border-b border-divider px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{c.topic}</h2>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
            <span>Buyer, through Amazon’s message relay</span>
            {c.order && (
              <>
                <span aria-hidden>·</span>
                <Link
                  to="/orders/$orderId"
                  params={{ orderId: c.order.id }}
                  className="ref text-brand-600 hover:underline"
                >
                  Order {c.order.ref}
                </Link>
              </>
            )}
            {c.replyDueAt && (
              <>
                <span aria-hidden>·</span>
                <ReplyDue at={c.replyDueAt} />
              </>
            )}
          </p>
        </div>
        <ThreadActions id={c.id} unread={c.unread > 0} state={c.state} />
      </div>
      <ol aria-label="Messages" className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        {t.messages.map((m) => (
          <li
            key={m.id}
            className={cn(
              'max-w-[80%] rounded-card border px-4 py-2.5 text-13',
              m.from === 'buyer'
                ? 'self-start border-border bg-rail'
                : 'self-end border-[#c3c8d0] bg-selected',
            )}
          >
            <p className="mb-1 text-xs text-ink-muted">
              {m.from === 'buyer' ? 'Buyer' : `You (${m.by ?? ''})`} ·{' '}
              <span className="num">{formatDateTime(m.at)}</span>
            </p>
            <p className="whitespace-pre-line">{m.text}</p>
          </li>
        ))}
      </ol>
      <div className="border-t border-divider px-5 py-4">
        <p className="mb-3 flex items-center gap-1.5 text-xs text-ink-muted">
          <Eye className="size-3.5" aria-hidden /> Each view is logged. Message text is deleted 30
          days after the last activity ({formatDate(t.deleteAfter)}).
        </p>
        <Field
          label="Reply"
          hint="Plain text, sent through Amazon. Links are blocked except to your own website."
          error={
            error ??
            (over
              ? `Too long by ${(reply.length - REPLY_LIMIT).toLocaleString('en-GB')} characters`
              : undefined)
          }
        >
          <textarea
            aria-label="Reply"
            value={reply}
            onChange={(e) => {
              setReply(e.target.value);
              setError(undefined);
            }}
            rows={4}
            className="w-full rounded-ctl border border-border bg-card px-3 py-2 text-13 shadow-card outline-none focus:border-brand-600"
          />
        </Field>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span
            className={cn('num text-xs', over ? 'font-medium text-danger' : 'text-ink-muted')}
            aria-live="polite"
          >
            {reply.length.toLocaleString('en-GB')} / {REPLY_LIMIT.toLocaleString('en-GB')}{' '}
            characters
          </span>
          <Button
            variant="primary"
            icon={<Send />}
            disabled={over}
            onClick={() => {
              if (reply.trim() === '') {
                setError('Write a reply first');
                return;
              }
              setReply('');
              toast({
                title: 'Reply queued',
                description: 'It is emailed to Amazon’s relay within a minute.',
                tone: 'success',
              });
            }}
          >
            Send reply
          </Button>
        </div>
      </div>
    </div>
  );
}
