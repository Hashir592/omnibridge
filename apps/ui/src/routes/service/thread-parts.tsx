/**
 * What the eBay and Amazon conversations share (CS-1, CS-2, CS-6): how the text is read and leaves
 * memory, the list of messages and the reply box. Each channel has a page of its own; the two are
 * never in one list.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Clock, Eye, OctagonAlert, Send, Trash2 } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { ConsoleError, ebayServiceApi, type ApiReply } from '../../auth/api.ts';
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
import { lateReply, lengthOf, textError, withTemplate } from './ebay-rules.ts';

/** How long after a reply the thread is read once more, to see whether it was confirmed. */
export const RECHECK_MS = 60_000;

interface MessageBase {
  id: string;
  from: 'buyer' | 'seller';
  sent_by: string | null;
  at: string;
  text: string;
  state: 'sending' | 'sent' | 'failed';
}
interface ThreadBase {
  conversation: { unread: number; last_message_at: string; last_message_from: 'buyer' | 'seller' };
  messages: MessageBase[];
  delete_after: string | null;
}

/**
 * One conversation with its text. Each read is logged as a view of buyer data, so it is read when
 * the user opens it, and once more a minute after a reply. Never on hover, on focus or on a
 * repeating timer, and the text leaves memory when the conversation is closed.
 */
export function useThread<T extends ThreadBase, Change extends { read?: boolean }>({
  channel,
  id,
  read,
  write,
}: {
  channel: 'ebay' | 'amazon';
  id: string;
  read: () => Promise<T>;
  write: (body: Change | { read: boolean }) => Promise<ApiReply<T['conversation']>>;
}) {
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const key = [`${channel}-thread`, id, persona];
  const list = [`${channel}-conversations`];
  const q = useQuery({
    queryKey: key,
    queryFn: read,
    enabled: !!session,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const t = q.data;
  const patch = (change: (t: T) => T) => qc.setQueryData<T>(key, (old) => old && change(old));
  const listChanged = () => void qc.invalidateQueries({ queryKey: list });

  const [busy, setBusy] = useState(false);
  const update = async (body: Change | { read: boolean }, done?: string) => {
    setBusy(true);
    const r = await write(body).catch(() => undefined);
    setBusy(false);
    if (r?.ok) {
      patch((old) => ({ ...old, conversation: r.body as T['conversation'] }));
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

  // One more read, a minute after a reply that is not confirmed yet.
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

  /** Shows a reply from its own answer. `part` is what else it changes in the conversation. */
  const sent = async (m: T['messages'][number], part: Partial<T['conversation']> = {}) => {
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
        ...part,
      },
      messages: old.messages.some((x) => x.id === m.id) ? old.messages : [...old.messages, m],
    }));
    listChanged();
  };

  return { q, t, unread, busy, update, sent, listChanged };
}

/** The frame while there is no text yet: loading, or why it could not be read. */
export function ThreadPending({
  error,
  retry,
  onClose,
}: {
  /** Null while it loads. */
  error: Error | null;
  retry: () => void;
  onClose: () => void;
}) {
  return (
    <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-col">
      <div className="px-3 pt-2 lg:hidden">
        <BackButton onClose={onClose} />
      </div>
      {error ? (
        <Failed status={error instanceof ConsoleError ? error.status : undefined} retry={retry} />
      ) : (
        <Loading />
      )}
    </section>
  );
}

export function BackButton({ onClose }: { onClose: () => void }) {
  return <IconButton label="Back to conversations" icon={<ArrowLeft />} onClick={onClose} />;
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

/** `next` says how to write to this buyer again. */
export function TextDeleted({ next }: { next: string }) {
  return (
    <div className="grid flex-1 place-items-center overflow-y-auto">
      <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
        <span className="mb-1 grid size-10 place-items-center rounded-full bg-surface text-ink-muted">
          <Trash2 className="size-5" aria-hidden />
        </span>
        <p className="text-sm font-medium">The text of this conversation was deleted</p>
        <p className="max-w-md text-13 text-ink-muted">
          Text goes 30 days after the last activity, or sooner when a buyer’s data has to be
          deleted. The dates and the order stay here. {next}
        </p>
      </div>
    </div>
  );
}

/** Oldest first, with a line for each London day. All of it is plain text: no HTML and no links. */
export function Messages<M extends MessageBase>({
  messages,
  before,
  bubble,
}: {
  messages: M[];
  /** Lines above the first message, for what is not shown. */
  before?: string[];
  bubble: (m: M) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const last = messages.at(-1)?.id;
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
      {before?.map((line) => (
        <p key={line} className="pb-3 text-center text-xs text-ink-muted">
          {line}
        </p>
      ))}
      <ol className="flex flex-col gap-2.5">
        {messages.map((m, i) => {
          const day = formatDate(m.at);
          const previous = messages[i - 1];
          return (
            <Fragment key={m.id}>
              {(!previous || formatDate(previous.at) !== day) && (
                <li className="num flex items-center gap-3 py-1.5 text-xs text-ink-muted">
                  <span aria-hidden className="h-px flex-1 bg-border" />
                  {day}
                  <span aria-hidden className="h-px flex-1 bg-border" />
                </li>
              )}
              {bubble(m)}
            </Fragment>
          );
        })}
      </ol>
    </div>
  );
}

export function Bubble({
  m,
  seller,
  sending,
  failed,
  children,
}: {
  m: MessageBase;
  /** Who wrote it when nobody is named. */
  seller: string;
  sending: string;
  failed: ReactNode;
  /** Under the text: the files that came with it. */
  children?: ReactNode;
}) {
  const buyer = m.from === 'buyer';
  return (
    <li
      className={cn(
        'flex max-w-[min(620px,85%)] flex-col gap-1',
        buyer ? 'self-start' : 'items-end self-end',
      )}
    >
      <p className="px-1 text-xs text-ink-muted">
        <span className="font-medium text-ink">{buyer ? 'Buyer' : (m.sent_by ?? seller)}</span>{' '}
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
        {children}
      </div>
      {m.state === 'sending' && (
        <p className="flex items-center gap-1.5 px-1 text-xs text-ink-muted">
          <Clock className="size-3.5 shrink-0" aria-hidden /> {sending}
        </p>
      )}
      {m.state === 'failed' && (
        <p className="flex items-start gap-1.5 px-1 text-xs">
          <OctagonAlert className="mt-px size-3.5 shrink-0 text-danger" aria-hidden />
          <span>{failed}</span>
        </p>
      )}
    </li>
  );
}

/** The reply box. What was typed stays until the server has taken it. */
export function Composer<M>({
  max,
  placeholder,
  hint,
  deleteAfter,
  reply,
  onSent,
  refused,
  fieldError,
  onLate,
}: {
  max: number;
  placeholder: string;
  hint?: string;
  deleteAfter: string | null;
  reply: (body: { client_ref: string; text: string }) => Promise<ApiReply<M>>;
  onSent: (m: M) => void;
  /** Why a reply was refused; undefined when it was told in another way. */
  refused: (r: ApiReply<M>) => string | undefined;
  /** A refusal that is about the text itself, shown at the box. */
  fieldError?: (r: ApiReply<M>) => string | undefined;
  /** An answer came after the conversation was closed. */
  onLate: () => void;
}) {
  const { session, persona } = useAppState();
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState<string>();
  const box = useRef<HTMLTextAreaElement>(null);
  const toast = useToast();
  const { busy, error, setError, run } = useWrite<M>(
    () => undefined,
    (r) => {
      // Another conversation is open by now: a reply that failed must still be heard of.
      onLate();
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
    const bad = textError(text, max, 'Write a reply first.');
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
      () => reply({ client_ref: ref, text: plain }),
      'The server did not answer. Press Send again: the buyer never gets the same reply twice.',
      (r) => {
        const atBox = fieldError?.(r);
        if (atBox !== undefined) {
          setWrong(atBox);
          box.current?.focus();
          return undefined;
        }
        if (!r.ok) return refused(r);
        attempt.current = undefined;
        setText('');
        onSent(r.body as M);
        return undefined;
      },
    );
  };

  const over = lengthOf(text) > max;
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
        error={over ? textError(text, max, '') : wrong}
        hint={hint}
        className="relative"
      >
        <TextArea
          ref={box}
          value={text}
          rows={3}
          readOnly={busy}
          placeholder={placeholder}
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
          {formatInt(lengthOf(text))} / {formatInt(max)}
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
