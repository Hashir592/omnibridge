import { CircleCheck, Download, FileText, Inbox, LoaderCircle, Mail, MailOpen } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  amazonMessagesApi,
  saveFile,
  type AmazonConversation,
  type AmazonMessage,
  type AmazonMessageAttachment,
  type AmazonThread,
} from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { useNow } from '../../lib/useNow.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { formatBytes } from '../finance/rules.ts';
import { OrderRef } from '../health/feedback.tsx';
import {
  AMAZON_REPLY_MAX,
  amazonReplyRefusal,
  fileRefusal,
  leftOutText,
  linkRefusal,
  notShown,
} from './amazon-rules.ts';
import { ReplyTimer } from './amazon-timer.tsx';
import {
  BackButton,
  Bubble,
  Composer,
  Messages,
  TextDeleted,
  ThreadPending,
  useThread,
} from './thread-parts.tsx';

/** One Amazon conversation with its text (CS-6). Each read of it is logged. */
export function AmazonThreadView({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const { q, t, unread, busy, update, sent, listChanged } = useThread({
    channel: 'amazon',
    id,
    read: () => amazonMessagesApi.thread(id),
    write: (body: { read?: boolean; done?: boolean }) => amazonMessagesApi.update(id, body),
  });
  if (!t) return <ThreadPending error={q.error} retry={() => void q.refetch()} onClose={onClose} />;

  const c = t.conversation;
  /** 409: the text is gone or the account is disconnected. Read it again to see which. */
  const readAgain = async () => {
    listChanged();
    const { data } = await q.refetch();
    // The reply box is gone then, and its message with it.
    if (data?.conversation.content === 'deleted')
      toast({
        title: 'The reply was not sent',
        description: 'The text of this conversation was deleted under the 30-day rule.',
        tone: 'error',
      });
  };
  return (
    <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-col">
      <Header
        t={t}
        busy={busy}
        onClose={onClose}
        onRead={() => void update({ read: unread }, unread ? 'Marked read' : 'Marked unread')}
        onDone={() => void update({ done: !c.done }, c.done ? 'Moved to the inbox' : 'Marked done')}
      />
      {c.content === 'deleted' ? (
        <TextDeleted next="If the buyer writes again, the new message appears here." />
      ) : (
        <>
          <Messages
            messages={t.messages}
            before={notShown(t)}
            bubble={(m) => <AmazonBubble conversationId={id} m={m} />}
          />
          <Composer<AmazonMessage>
            max={AMAZON_REPLY_MAX}
            placeholder="Plain text, sent to the buyer through Amazon"
            hint="Amazon allows no marketing, and no links but those to your own website. A reply cannot carry files."
            deleteAfter={t.delete_after}
            reply={(body) => amazonMessagesApi.reply(id, body)}
            // The seller wrote last now, so there is no timer (CS-6).
            onSent={(m) => void sent(m, { reply_due_at: null })}
            onLate={listChanged}
            fieldError={linkRefusal}
            refused={(r) => {
              if (r.status === 409) void readAgain();
              return amazonReplyRefusal(r);
            }}
          />
        </>
      )}
    </section>
  );
}

function Header({
  t,
  busy,
  onClose,
  onRead,
  onDone,
}: {
  t: AmazonThread;
  busy: boolean;
  onClose: () => void;
  onRead: () => void;
  onDone: () => void;
}) {
  const c: AmazonConversation = t.conversation;
  const { session, company } = useAppState();
  const now = useNow();
  const account = session?.channelAccounts.find((a) => a.id === c.channel_account_id);
  const owner = company(c.company_id);
  const unread = c.unread > 0;
  return (
    <header className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-border px-5 py-3 max-lg:pl-2">
      <span className="lg:hidden">
        <BackButton onClose={onClose} />
      </span>
      <div className="min-w-0 flex-1 basis-60">
        <div className="flex flex-wrap items-center gap-x-3">
          <h2 className="line-clamp-2 min-w-0 text-sm leading-6 font-semibold [overflow-wrap:anywhere]">
            {t.subject ?? 'Conversation with an Amazon buyer'}
          </h2>
          {c.reply_due_at !== null && <ReplyTimer dueAt={c.reply_due_at} now={now} />}
        </div>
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
            <span className="truncate">{account?.name ?? 'Amazon account'}</span>
          </span>
        </p>
      </div>
      <div className="flex gap-1.5">
        <Button size="sm" disabled={busy} icon={unread ? <MailOpen /> : <Mail />} onClick={onRead}>
          {unread ? 'Mark read' : 'Mark unread'}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          icon={c.done ? <Inbox /> : <CircleCheck />}
          onClick={onDone}
        >
          {c.done ? 'Move to inbox' : 'Mark done'}
        </Button>
      </div>
    </header>
  );
}

function AmazonBubble({ conversationId, m }: { conversationId: string; m: AmazonMessage }) {
  return (
    <Bubble
      m={m}
      seller="Your team"
      sending="On its way to Amazon"
      failed={
        <>
          <span className="font-medium">Not confirmed as sent.</span> Check the conversation in
          Seller Central before you write it again.
        </>
      }
    >
      {(m.attachments.length > 0 || m.attachments_left_out > 0) && (
        <div className="mt-2.5 flex flex-col gap-1.5">
          {m.attachments.length > 0 && (
            <ul aria-label="Files" className="flex flex-col gap-1.5">
              {m.attachments.map((a) => (
                <FileRow key={a.id} conversationId={conversationId} a={a} />
              ))}
            </ul>
          )}
          {m.attachments_left_out > 0 && (
            <p className="text-xs text-ink-muted">{leftOutText(m.attachments_left_out)}</p>
          )}
        </div>
      )}
    </Bubble>
  );
}

/** One file. Only a clean one can be downloaded, and each download is logged. */
function FileRow({ conversationId, a }: { conversationId: string; a: AmazonMessageAttachment }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const download = async () => {
    setBusy(true);
    setError(undefined);
    const r = await amazonMessagesApi.download(conversationId, a.id).catch(() => undefined);
    setBusy(false);
    if (r?.ok) saveFile(r.body as Blob, a.filename);
    else setError(fileRefusal(r));
  };
  return (
    <li className="rounded-ctl border border-border bg-card px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <FileText className="size-4 shrink-0 text-ink-muted" aria-hidden />
        <span className="min-w-0 flex-1 basis-40">
          <span className="block truncate font-medium" title={a.filename}>
            {a.filename}
          </span>
          <span className="num block text-xs leading-4 text-ink-muted">
            {formatBytes(a.size_bytes)}
          </span>
        </span>
        {a.state === 'clean' ? (
          <Button
            size="sm"
            icon={<Download />}
            busy={busy}
            aria-label={`Download ${a.filename}`}
            onClick={() => void download()}
          >
            Download
          </Button>
        ) : a.state === 'scanning' ? (
          <span className="inline-flex items-center gap-1.5 text-13 text-ink-muted">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden /> Being checked
            for viruses
          </span>
        ) : a.state === 'infected' ? (
          <StatusLabel tone="danger">Removed: it held a virus</StatusLabel>
        ) : (
          <StatusLabel tone="warning">Could not be checked</StatusLabel>
        )}
      </div>
      {error !== undefined && (
        <div className="pt-1.5">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </li>
  );
}
