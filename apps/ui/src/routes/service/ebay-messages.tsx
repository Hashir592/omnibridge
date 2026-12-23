import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { CornerUpLeft } from 'lucide-react';
import { useAppState } from '../../app/session.tsx';
import {
  ebayServiceApi,
  type EbayConversation,
  type EbayConversationPage,
  type InboxView,
} from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDateTime, formatInt, formatWhen } from '../../lib/format.ts';
import { aboutOf } from './ebay-rules.ts';
import { Thread } from './ebay-thread.tsx';
import { InboxFrame, type InboxSearch } from './inbox-parts.tsx';
import { ServiceShell } from './parts.tsx';

export type EbayInboxSearch = InboxSearch<InboxView>;

const route = getRouteApi('/customer-service');

/** CS-1: the eBay inbox. eBay only; Amazon's messages and feedback have their own sections. */
export function EbayMessagesPage() {
  return (
    <ServiceShell list>
      <Inbox />
    </ServiceShell>
  );
}

function Inbox() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/customer-service' });
  return (
    <InboxFrame<EbayConversation, InboxView>
      channel="ebay"
      label="eBay"
      tabs={[
        { id: 'open', label: 'Inbox' },
        { id: 'unread', label: 'Unread' },
        { id: 'archived', label: 'Archived' },
      ]}
      search={search}
      setSearch={(patch, replace = false) =>
        void navigate({ search: (prev: EbayInboxSearch) => ({ ...prev, ...patch }), replace })
      }
      read={ebayServiceApi.conversations}
      row={(c, active, onOpen) => (
        <ConversationRow key={c.id} c={c} active={active} onOpen={onOpen} />
      )}
      empty={(view, updated_at, connected) => (
        <NothingHere view={view} page={{ updated_at }} connected={connected} />
      )}
      thread={(id, onClose) => <Thread key={id} id={id} onClose={onClose} />}
      neverRead="One account is being read for the first time"
    />
  );
}

export function NothingHere({
  view,
  page,
  connected,
}: {
  view: InboxView;
  page: Pick<EbayConversationPage, 'updated_at'>;
  connected: boolean;
}) {
  if (!connected) return <NoEbayAccount what="Messages from eBay buyers" />;
  if (page.updated_at === null)
    return (
      <EmptyState
        title="The first read is on its way"
        body="OmniBridge is fetching this account's conversations from eBay. They appear here in a few minutes."
      />
    );
  if (view === 'archived')
    return (
      <EmptyState
        title="Nothing archived"
        body="Archive a conversation when it is done. It moves here, and on eBay too."
      />
    );
  return (
    <EmptyState
      title={view === 'unread' ? 'No unread messages' : 'Nothing needs a reply'}
      body="New messages from eBay buyers arrive here within a few minutes."
    />
  );
}

/** No eBay account in the company chosen above. Only an admin can connect one. */
export function NoEbayAccount({ what }: { what: string }) {
  const { session, companyId } = useAppState();
  const navigate = useNavigate();
  const admin = session?.user.isAdmin === true;
  return (
    <EmptyState
      title={companyId === 'all' ? 'No eBay accounts yet' : 'No eBay accounts for this company'}
      body={
        admin
          ? `${what} appear here once an eBay account is connected.`
          : `${what} appear here once your admin connects an eBay account.`
      }
      action={
        admin
          ? { label: 'Open Connections', onClick: () => void navigate({ to: '/connections' }) }
          : undefined
      }
    />
  );
}

function ConversationRow({
  c,
  active,
  onOpen,
}: {
  c: EbayConversation;
  active: boolean;
  onOpen: () => void;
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
        <span className="flex w-full items-baseline gap-3">
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-13',
              unread ? 'font-semibold text-ink' : 'text-ink',
            )}
          >
            {aboutOf(c)}
          </span>
          <span
            className={cn(
              'num shrink-0 text-xs',
              unread ? 'font-medium text-ink' : 'text-ink-muted',
            )}
            title={formatDateTime(c.last_message_at)}
          >
            {formatWhen(c.last_message_at)}
          </span>
        </span>
        <span className="flex w-full items-center gap-3 text-xs text-ink-muted">
          <span className="min-w-0 flex-1 truncate">
            <span className="ref">
              {c.content === 'deleted'
                ? 'Text deleted after 30 days'
                : (c.buyer_masked ?? 'Buyer not shown')}
            </span>
            {c.order && <span className="ref"> · Order {c.order.order_ref}</span>}
          </span>
          {unread ? (
            <span
              className="num shrink-0 rounded-full bg-side px-1.5 text-[11px] leading-[18px] font-medium text-white"
              aria-label={`${formatInt(c.unread)} unread`}
            >
              {formatInt(c.unread)}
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
          <span className="truncate">{account?.name ?? 'eBay account'}</span>
        </span>
      </button>
    </li>
  );
}
