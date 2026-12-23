import { Archive, Inbox, Mail, MailOpen, Paperclip } from 'lucide-react';
import { useAppState } from '../../app/session.tsx';
import { ebayServiceApi, type EbayConversation, type EbayMessage } from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { Button } from '../../kit/Button.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { OrderRef } from '../health/feedback.tsx';
import { MESSAGE_MAX, aboutOf, filesText, replyRefusal } from './ebay-rules.ts';
import {
  BackButton,
  Bubble,
  Composer,
  Messages,
  TextDeleted,
  ThreadPending,
  useThread,
} from './thread-parts.tsx';

export { RECHECK_MS } from './thread-parts.tsx';

/** One eBay conversation with its text (CS-1, CS-2). */
export function Thread({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const { q, t, unread, busy, update, sent, listChanged } = useThread({
    channel: 'ebay',
    id,
    read: () => ebayServiceApi.thread(id),
    write: (body: { read?: boolean; archived?: boolean }) => ebayServiceApi.update(id, body),
  });
  if (!t) return <ThreadPending error={q.error} retry={() => void q.refetch()} onClose={onClose} />;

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
        <TextDeleted next="To write to this buyer again, open the conversation on eBay." />
      ) : (
        <>
          <Messages
            messages={t.messages}
            before={
              t.older_on_ebay
                ? ['Older messages are on eBay. Open the conversation there to read them.']
                : []
            }
            bubble={(m) => <EbayBubble m={m} />}
          />
          <Composer<EbayMessage>
            max={MESSAGE_MAX}
            placeholder="Plain text, sent to the buyer through eBay"
            deleteAfter={t.delete_after}
            reply={(body) => ebayServiceApi.reply(id, body)}
            onSent={(m) => void sent(m)}
            onLate={listChanged}
            refused={(r) => {
              if (r.status !== 409) return replyRefusal(r);
              toast({
                title: 'The reply was not sent',
                description: 'The text of this conversation was deleted under the 30-day rule.',
                tone: 'error',
              });
              void q.refetch();
              listChanged();
              return undefined;
            }}
          />
        </>
      )}
    </section>
  );
}

function EbayBubble({ m }: { m: EbayMessage }) {
  return (
    <Bubble
      m={m}
      seller="Sent on eBay"
      sending="On its way to eBay"
      failed={
        <>
          <span className="font-medium">Not confirmed by eBay.</span> Check the conversation on eBay
          before you write it again.
        </>
      }
    >
      {m.attachments > 0 && (
        <p className="mt-2 flex items-center gap-1.5 border-t border-divider pt-2 text-xs text-ink-muted">
          <Paperclip className="size-3.5 shrink-0" aria-hidden /> {filesText(m.attachments)}
        </p>
      )}
    </Bubble>
  );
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
