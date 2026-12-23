import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { CircleCheck, CornerUpLeft } from 'lucide-react';
import { useAppState } from '../../app/session.tsx';
import {
  amazonMessagesApi,
  type AmazonConversation,
  type AmazonInboxView,
} from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDateTime, formatInt, formatWhen } from '../../lib/format.ts';
import { useNow } from '../../lib/useNow.ts';
import { AmazonThreadView } from './amazon-thread.tsx';
import { ReplyTimer } from './amazon-timer.tsx';
import { InboxFrame, type InboxSearch } from './inbox-parts.tsx';
import { ServiceShell } from './parts.tsx';

export type AmazonInboxSearch = InboxSearch<AmazonInboxView>;

const route = getRouteApi('/customer-service/amazon-messages');

/** CS-6: the Amazon inbox, on a page of its own. Never one list with eBay's. */
export function AmazonMessagesPage() {
  return (
    <ServiceShell list>
      <AmazonInbox />
    </ServiceShell>
  );
}

function AmazonInbox() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/customer-service/amazon-messages' });
  const now = useNow();
  return (
    <InboxFrame<AmazonConversation, AmazonInboxView>
      channel="amazon"
      label="Amazon"
      tabs={[
        { id: 'open', label: 'Inbox' },
        { id: 'unread', label: 'Unread' },
        { id: 'done', label: 'Done' },
      ]}
      search={search}
      setSearch={(patch, replace = false) =>
        void navigate({ search: (prev: AmazonInboxSearch) => ({ ...prev, ...patch }), replace })
      }
      read={amazonMessagesApi.conversations}
      row={(c, active, onOpen) => (
        <ConversationRow key={c.id} c={c} active={active} onOpen={onOpen} now={now} />
      )}
      empty={(view, updatedAt, connected) => (
        <NoAmazonMessages view={view} updatedAt={updatedAt} connected={connected} />
      )}
      thread={(id, onClose) => <AmazonThreadView key={id} id={id} onClose={onClose} />}
      neverRead="Not read yet"
    />
  );
}

/** Three different things: no account, not set up or not read yet, and nothing in this view. */
export function NoAmazonMessages({
  view,
  updatedAt,
  connected,
}: {
  view: AmazonInboxView;
  updatedAt: string | null;
  connected: boolean;
}) {
  const { session, companyId } = useAppState();
  const navigate = useNavigate();
  const admin = session?.user.isAdmin === true;
  const action = admin
    ? { label: 'Open Connections', onClick: () => void navigate({ to: '/connections' }) }
    : undefined;
  if (!connected)
    return (
      <EmptyState
        title={
          companyId === 'all' ? 'No Amazon accounts yet' : 'No Amazon accounts for this company'
        }
        body={
          admin
            ? 'Messages from Amazon buyers appear here once an Amazon account is connected.'
            : 'Messages from Amazon buyers appear here once your admin connects an Amazon account.'
        }
        action={action}
      />
    );
  if (updatedAt === null)
    return (
      <EmptyState
        title="No messages from Amazon yet"
        body={
          admin
            ? 'Set up buyer messages on the Amazon account in Connections. It takes two steps in Seller Central.'
            : 'Buyer messages must be set up first. Ask your admin to do it in Connections.'
        }
        action={action}
      />
    );
  if (view === 'done')
    return (
      <EmptyState
        title="Nothing marked done"
        body="Mark a conversation done when it needs nothing more. It comes back if the buyer writes again."
      />
    );
  return (
    <EmptyState
      title={view === 'unread' ? 'No unread messages' : 'Nothing needs a reply'}
      body="New messages from Amazon buyers arrive here within a few minutes."
    />
  );
}

function ConversationRow({
  c,
  active,
  onOpen,
  now,
}: {
  c: AmazonConversation;
  active: boolean;
  onOpen: () => void;
  now: number;
}) {
  const { session, company } = useAppState();
  const account = session?.channelAccounts.find((a) => a.id === c.channel_account_id);
  const owner = company(c.company_id);
  const unread = c.unread > 0;
  return (
    <li className="border-b border-divider last:border-0">
      <button
        onClick={onOpen}
        aria-current={active ? 'true' : undefined}
        className={cn(
          'relative flex w-full flex-col gap-1 py-3 pr-4 pl-5 text-left focus-visible:outline-offset-[-2px]',
          active ? 'bg-selected' : 'hover:bg-hover',
        )}
      >
        {active && <span aria-hidden className="absolute inset-y-0 left-0 w-[3px] bg-side" />}
        <span className="flex w-full items-center gap-2">
          <span className={cn('min-w-0 truncate text-13 text-ink', unread && 'font-semibold')}>
            {c.order ? (
              <>
                Order <span className="ref">{c.order.order_ref}</span>
              </>
            ) : (
              'No order'
            )}
          </span>
          {unread && (
            <span
              className="num shrink-0 rounded-full bg-side px-1.5 text-[11px] leading-[18px] font-medium text-white"
              aria-label={`${formatInt(c.unread)} unread`}
            >
              {formatInt(c.unread)}
            </span>
          )}
          <span
            className={cn(
              'num ml-auto shrink-0 text-xs',
              unread ? 'font-medium text-ink' : 'text-ink-muted',
            )}
            title={formatDateTime(c.last_message_at)}
          >
            {formatWhen(c.last_message_at)}
          </span>
        </span>
        <span className="flex w-full items-center gap-3 text-xs text-ink-muted">
          <span className="min-w-0 flex-1 truncate">
            {c.content === 'deleted' ? (
              'Text deleted after 30 days'
            ) : c.buyer_masked === null ? (
              'Buyer not shown'
            ) : (
              <>
                Buyer <span className="ref">{c.buyer_masked}</span>
              </>
            )}
          </span>
          {c.reply_due_at !== null ? (
            <ReplyTimer dueAt={c.reply_due_at} now={now} />
          ) : c.done ? (
            <span className="flex shrink-0 items-center gap-1">
              <CircleCheck className="size-3.5" aria-hidden /> Done
            </span>
          ) : (
            c.last_message_from === 'seller' && (
              <span className="flex shrink-0 items-center gap-1">
                <CornerUpLeft className="size-3.5" aria-hidden /> You wrote last
              </span>
            )
          )}
        </span>
        <span className="flex w-full items-center gap-1.5 text-xs text-ink-muted">
          {owner && <CompanySwatch company={owner} />}
          <span className="truncate">{account?.name ?? 'Amazon account'}</span>
        </span>
      </button>
    </li>
  );
}
