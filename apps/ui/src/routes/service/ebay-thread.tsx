import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowLeft,
  Clock,
  Eye,
  Inbox,
  Mail,
  MailOpen,
  OctagonAlert,
  Paperclip,
  Send,
  Trash2,
} from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  ConsoleError,
  ebayServiceApi,
  type EbayConversation,
  type EbayMessage,
  type EbayThread,
} from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { Button, IconButton } from '../../kit/Button.tsx';
import { Field, TextArea } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { Skeleton, useDelayed } from '../../kit/Skeleton.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDate, formatDateTime, formatInt, formatTime } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { OrderRef } from '../health/feedback.tsx';
import {
  MESSAGE_MAX,
  aboutOf,
  filesText,
  lateReply,
  lengthOf,
  replyRefusal,
  textError,
  withTemplate,
} from './ebay-rules.ts';

/** How long after a reply the thread is read once more, to see whether eBay confirmed it. */
export const RECHECK_MS = 60_000;

/**
 * One conversation with its text (CS-1, CS-2). Each read is logged as a view of buyer data, so it
 * is read when the user opens it, and once more a minute after a reply. Never on hover, on focus or
 * on a repeating timer, and the text leaves memory when the conversation is closed.
 */
export function Thread({ id, onClose }: { id: string; onClose: () => void }) {
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['ebay-thread', id, persona];
  const q = useQuery({
    queryKey: key,
    queryFn: () => ebayServiceApi.thread(id),
    enabled: !!session,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const t = q.data;
  const patch = (change: (t: EbayThread) => EbayThread) =>
    qc.setQueryData<EbayThread>(key, (old) => old && change(old));
  const listChanged = () => void qc.invalidateQueries({ queryKey: ['ebay-conversations'] });

  const [busy, setBusy] = useState(false);
  const update = async (body: { read?: boolean; archived?: boolean }, done?: string) => {
    setBusy(true);
    const r = await ebayServiceApi.update(id, body).catch(() => undefined);
    setBusy(false);
    if (r?.ok) {
      patch((old) => ({ ...old, conversation: r.body as EbayConversation }));
      listChanged();
      if (done) toast({ title: done, tone: 'success' });
    } else if (done) toast({ title: 'That did not save. Try again.', tone: 'error' });
  };

  // Opening a conversation marks it read, once: "Mark unread" then stays until it is opened again.
  const opened = useRef(false);
  const unread = (t?.conversation.unread ?? 0) > 0;
  useEffect(() => {
    if (!t || opened.current) return;
    opened.current = true;
    if (unread) void update({ read: true });
  }, [t]);

  // One more read, a minute after a reply that eBay has not confirmed yet.
  const waiting = t?.messages.findLast((m) => m.state === 'sending')?.id;
  const checked = useRef<string>(undefined);
  useEffect(() => {
    if (waiting === undefined || checked.current === waiting) return;
    const timer = setTimeout(() => {
      checked.current = waiting;
      void q.refetch();
    }, RECHECK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [waiting]);

  if (!t)
    return (
      <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-col">
        <div className="px-3 pt-2 lg:hidden">
          <BackButton onClose={onClose} />
        </div>
        {q.isError ? (
          <Failed
            status={q.error instanceof ConsoleError ? q.error.status : undefined}
            retry={() => void q.refetch()}
          />
        ) : (
          <Loading />
        )}
      </section>
    );

  const c = t.conversation;
  return (
    <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-col">
      <Header
        c={c}
        busy={busy}
        onClose={onClose}
        onRead={() => void update({ read: unread }, unread ? 'Marked read' : 'Marked unread')}
        onArchive={() =>
          void update(
            { archived: !c.archived },
            c.archived ? 'Moved to the inbox' : 'Archived, on eBay too',
          )
        }
      />
      {c.content === 'deleted' ? (
        <TextDeleted />
      ) : (
        <>
          <Messages t={t} />
          <Composer
            id={id}
            deleteAfter={t.delete_after}
            onSent={async (m) => {
              // A read that is still under way does not know this reply, so it must not replace it.
              await qc.cancelQueries({ queryKey: key });
              patch((old) => ({
                ...old,
                // A reply is activity, so the 30 days start again (CS-2).
                delete_after: new Date(Date.parse(m.at) + 30 * 86_400_000).toISOString(),
                conversation: {
                  ...old.conversation,
                  last_message_at: m.at,
                  last_message_from: 'seller',
                },
                messages: old.messages.some((x) => x.id === m.id)
                  ? old.messages
                  : [...old.messages, m],
              }));
              listChanged();
            }}
            onGone={() => {
              toast({
                title: 'The reply was not sent',
                description: 'The text of this conversation was deleted under the 30-day rule.',
                tone: 'error',
              });
              void q.refetch();
              listChanged();
            }}
          />
        </>
      )}
    </section>
  );
}

function BackButton({ onClose }: { onClose: () => void }) {
  return <IconButton label="Back to conversations" icon={<ArrowLeft />} onClick={onClose} />;
}

function Header({
  c,
  busy,
  onClose,
  onRead,
  onArchive,
}: {
  c: EbayConversation;
  busy: boolean;
  onClose: () => void;
  onRead: () => void;
  onArchive: () => void;
}) {
  const { session, company } = useAppState();
  const account = session?.channelAccounts.find((a) => a.id === c.channel_account_id);
  const owner = company(c.company_id);
  const unread = c.unread > 0;
  return (
    <header className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-border px-5 py-3 max-lg:pl-2">
      <span className="lg:hidden">
        <BackButton onClose={onClose} />
      </span>
      <div className="min-w-0 flex-1 basis-60">
        <h2 className="truncate text-sm leading-6 font-semibold" title={aboutOf(c)}>
          {aboutOf(c)}
        </h2>
        <p className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-ink-muted">
          <span>
            Buyer <span className="ref font-medium text-ink">{c.buyer_masked ?? 'not shown'}</span>
          </span>
          {c.order && (
            <span>
              Order <OrderRef f={{ order_id: c.order.id, order_ref: c.order.order_ref }} />
            </span>
          )}
          <span className="flex min-w-0 items-center gap-1.5">
            {owner && <CompanySwatch company={owner} />}
            <span className="truncate">{account?.name ?? 'eBay account'}</span>
          </span>
          {c.listing?.title != null && <span className="ref">Item {c.listing.item_id}</span>}
        </p>
      </div>
      <div className="flex gap-1.5">
        <Button size="sm" disabled={busy} icon={unread ? <MailOpen /> : <Mail />} onClick={onRead}>
          {unread ? 'Mark read' : 'Mark unread'}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          icon={c.archived ? <Inbox /> : <Archive />}
          onClick={onArchive}
        >
          {c.archived ? 'Move to inbox' : 'Archive'}
        </Button>
      </div>
    </header>
  );
}

function Loading() {
  const late = useDelayed(true);
  return (
    <div role="status" aria-busy className="flex flex-col gap-4 px-5 py-5">
      <span className="sr-only">Loading…</span>
      {late && (
        <>
          <Skeleton className="h-4 w-72 max-w-full" />
          <Skeleton className="mt-4 h-16 w-3/5 rounded-card" />
          <Skeleton className="h-16 w-3/5 self-end rounded-card" />
          <Skeleton className="h-10 w-2/5 rounded-card" />
        </>
      )}
    </div>
  );
}

function Failed({ status, retry }: { status: number | undefined; retry: () => void }) {
  if (status === 404)
    return (
      <EmptyState
        title="Conversation not found"
        body="It is no longer here, or it belongs to a company you cannot see. Choose another one from the list."
      />
    );
  return (
    <ErrorState
      title={
        status === 503 ? 'Buyer messages cannot be reached right now' : 'This could not be opened'
      }
      body={
        status === 503
          ? 'The store that holds buyer data is not answering. Nothing is lost: try again in a minute.'
          : 'The server did not answer. Try again; if it keeps failing, check Status.'
      }
      action={{ label: 'Try again', onClick: retry }}
    />
  );
}

function TextDeleted() {
  return (
    <div className="grid flex-1 place-items-center overflow-y-auto">
      <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
        <span className="mb-1 grid size-10 place-items-center rounded-full bg-surface text-ink-muted">
          <Trash2 className="size-5" aria-hidden />
        </span>
        <p className="text-sm font-medium">The text was deleted under the 30-day rule</p>
        <p className="max-w-md text-13 text-ink-muted">
          Messages are kept for 30 days after the last activity. The dates and the order stay here.
          To write to this buyer again, open the conversation on eBay.
        </p>
      </div>
    </div>
  );
}

/** Oldest first, with a line for each London day. All of it is plain text: no HTML and no links. */
function Messages({ t }: { t: EbayThread }) {
  const box = useRef<HTMLDivElement>(null);
  const last = t.messages.at(-1)?.id;
  // Open on the newest message, and follow a reply that was just written.
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [last]);
  return (
    <div
      ref={box}
      role="log"
      aria-label="Messages"
      // Focusable, so it scrolls with the arrow keys (WCAG 2.1.1).
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto bg-rail px-5 py-4 focus-visible:outline-offset-[-2px]"
    >
      {t.older_on_ebay && (
        <p className="pb-3 text-center text-xs text-ink-muted">
          Older messages are on eBay. Open the conversation there to read them.
        </p>
      )}
      <ol className="flex flex-col gap-2.5">
        {t.messages.map((m, i) => {
          const day = formatDate(m.at);
          const before = t.messages[i - 1];
          return (
            <Fragment key={m.id}>
              {(!before || formatDate(before.at) !== day) && (
                <li className="num flex items-center gap-3 py-1.5 text-xs text-ink-muted">
                  <span aria-hidden className="h-px flex-1 bg-border" />
                  {day}
                  <span aria-hidden className="h-px flex-1 bg-border" />
                </li>
              )}
              <Bubble m={m} />
            </Fragment>
          );
        })}
      </ol>
    </div>
  );
}

function Bubble({ m }: { m: EbayMessage }) {
  const buyer = m.from === 'buyer';
  return (
    <li
      className={cn(
        'flex max-w-[min(620px,85%)] flex-col gap-1',
        buyer ? 'self-start' : 'items-end self-end',
      )}
    >
      <p className="px-1 text-xs text-ink-muted">
        <span className="font-medium text-ink">
          {buyer ? 'Buyer' : (m.sent_by ?? 'Sent on eBay')}
        </span>{' '}
        <span className="num" title={formatDateTime(m.at)}>
          {formatTime(m.at)}
        </span>
      </p>
      <div
        className={cn(
          'rounded-card border px-3.5 py-2.5 text-13 leading-5',
          buyer ? 'border-border bg-card' : 'border-[#cbd5e6] bg-selected',
        )}
      >
        <p className="[overflow-wrap:anywhere] whitespace-pre-line">{m.text}</p>
        {m.attachments > 0 && (
          <p className="mt-2 flex items-center gap-1.5 border-t border-divider pt-2 text-xs text-ink-muted">
            <Paperclip className="size-3.5 shrink-0" aria-hidden /> {filesText(m.attachments)}
          </p>
        )}
      </div>
      {m.state === 'sending' && (
        <p className="flex items-center gap-1.5 px-1 text-xs text-ink-muted">
          <Clock className="size-3.5 shrink-0" aria-hidden /> On its way to eBay
        </p>
      )}
      {m.state === 'failed' && (
        <p className="flex items-start gap-1.5 px-1 text-xs">
          <OctagonAlert className="mt-px size-3.5 shrink-0 text-danger" aria-hidden />
          <span>
            <span className="font-medium">Not confirmed by eBay.</span> Check the conversation on
            eBay before you write it again.
          </span>
        </p>
      )}
    </li>
  );
}

function Composer({
  id,
  deleteAfter,
  onSent,
  onGone,
}: {
  id: string;
  deleteAfter: string | null;
  onSent: (m: EbayMessage) => Promise<void>;
  onGone: () => void;
}) {
  const { session, persona } = useAppState();
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState<string>();
  const box = useRef<HTMLTextAreaElement>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const { busy, error, setError, run } = useWrite<EbayMessage>(
    () => undefined,
    (r) => {
      // Another conversation is open by now: a reply that failed must still be heard of.
      void qc.invalidateQueries({ queryKey: ['ebay-conversations'] });
      if (!r?.ok) toast(lateReply(r));
    },
  );
  // One client_ref for one reply: the same text tried again must not reach the buyer twice.
  const attempt = useRef<{ text: string; ref: string }>(undefined);
  const saved = useQuery({
    queryKey: ['reply-templates', persona],
    queryFn: () => ebayServiceApi.templates(),
    enabled: !!session,
  });

  const send = () => {
    const bad = textError(text, MESSAGE_MAX, 'Write a reply first.');
    setWrong(bad);
    if (bad !== undefined) {
      box.current?.focus();
      return;
    }
    const plain = text.trim();
    if (attempt.current?.text !== plain)
      attempt.current = { text: plain, ref: crypto.randomUUID() };
    const { ref } = attempt.current;
    void run(
      () => ebayServiceApi.reply(id, { client_ref: ref, text: plain }),
      'The server did not answer. Press Send again: the buyer never gets the same reply twice.',
      (r) => {
        if (r.status === 409) {
          onGone();
          return undefined;
        }
        if (!r.ok) return replyRefusal(r);
        attempt.current = undefined;
        setText('');
        void onSent(r.body as EbayMessage);
        return undefined;
      },
    );
  };

  const over = lengthOf(text) > MESSAGE_MAX;
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      className="border-t border-border px-5 pt-3 pb-3.5"
    >
      <Field
        label="Reply"
        error={over ? textError(text, MESSAGE_MAX, '') : wrong}
        className="relative"
      >
        <TextArea
          ref={box}
          value={text}
          rows={3}
          readOnly={busy}
          placeholder="Plain text, sent to the buyer through eBay"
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
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
        {saved.isError ? (
          <span className="text-xs text-ink-muted">Saved replies could not load.</span>
        ) : (
          (saved.data ?? []).length > 0 && (
            <div className="w-56">
              <Select
                label="Insert a saved reply"
                placeholder="Insert a saved reply"
                options={(saved.data ?? []).map((x) => ({ value: x.id, label: x.name }))}
                value={null}
                disabled={busy}
                onChange={(v) => {
                  const tpl = saved.data?.find((x) => x.id === v);
                  if (!tpl) return;
                  setText((now) => withTemplate(now, tpl.text));
                  setWrong(undefined);
                  box.current?.focus();
                }}
              />
            </div>
          )
        )}
        <span
          className={cn('num ml-auto text-xs', over ? 'font-medium text-danger' : 'text-ink-muted')}
        >
          {formatInt(lengthOf(text))} / {formatInt(MESSAGE_MAX)}
        </span>
        <Button type="submit" variant="primary" icon={<Send />} busy={busy} disabled={over}>
          Send reply
        </Button>
      </div>
      <p className="num mt-2.5 flex items-start gap-1.5 text-xs text-ink-muted">
        <Eye className="mt-px size-3.5 shrink-0" aria-hidden />
        <span>
          Each view is logged.
          {deleteAfter !== null &&
            ` The text is deleted on ${formatDate(deleteAfter)}, 30 days after the last activity.`}
        </span>
      </p>
    </form>
  );
}
