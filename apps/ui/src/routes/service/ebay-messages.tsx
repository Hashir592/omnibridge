import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { CornerUpLeft, MessagesSquare, MessageSquareText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  ebayServiceApi,
  type EbayConversation,
  type EbayConversationPage,
  type InboxView,
} from '../../auth/api.ts';
import { CompanySwatch } from '../../components/badges.tsx';
import { DataAge } from '../../components/DataAge.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { Button } from '../../kit/Button.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDateTime, formatInt, formatWhen } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import { useFirstPageWhenEmpty } from '../finance/parts.tsx';
import { aboutOf } from './ebay-rules.ts';
import { Thread } from './ebay-thread.tsx';
import { ServiceShell } from './parts.tsx';
import { TemplatesDialog } from './reply-templates.tsx';

export interface EbayInboxSearch {
  view?: Exclude<InboxView, 'open'> | undefined;
  account?: string | undefined;
  /** The open conversation. */
  c?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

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
  const { session, persona, companyId } = useAppState();
  const [editing, setEditing] = useState(false);
  const accounts = (session?.channelAccounts ?? []).filter(
    (a) => a.channel === 'ebay' && (companyId === 'all' || a.companyId === companyId),
  );
  // An account of another company than the one chosen above is no filter: the list shows all.
  const account = accounts.find((a) => a.id === search.account)?.id;
  const view: InboxView = search.view ?? 'open';
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<EbayInboxSearch>, replace = false) =>
    void navigate({ search: (prev: EbayInboxSearch) => ({ ...prev, ...patch }), replace });
  const filter = {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: account,
    view,
  };
  const q = useQuery({
    queryKey: ['ebay-conversations', filter, persona, page, size],
    queryFn: () => ebayServiceApi.conversations({ ...filter, page, limit: size }),
    // Keep what is on screen while the next answer loads, so an action never flashes empty.
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, q.data, () => {
    setSearch({ page: undefined }, true);
  });
  // A conversation of the company that was chosen before is not left open beside another one's list.
  const company = useRef(companyId);
  useEffect(() => {
    if (company.current === companyId) return;
    company.current = companyId;
    setSearch({ c: undefined, page: undefined }, true);
  }, [companyId]);

  const items = q.data?.items ?? [];
  const list = useRef<HTMLDivElement>(null);
  const scrollKey = JSON.stringify([filter, page, size]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [scrollKey]);

  return (
    <>
      {/* On a phone or tablet an open conversation takes the whole page. */}
      <div className={cn('shrink-0', search.c !== undefined && 'max-lg:hidden')}>
        <ListToolbar
          views={
            <ViewTabs<InboxView>
              label="Message views"
              value={view}
              onChange={(v) => {
                setSearch({ view: v === 'open' ? undefined : v, page: undefined }, true);
              }}
              tabs={[
                { id: 'open', label: 'Inbox', count: q.data?.view_counts.open },
                { id: 'unread', label: 'Unread', count: q.data?.view_counts.unread },
                { id: 'archived', label: 'Archived', count: q.data?.view_counts.archived },
              ]}
            />
          }
        >
          {accounts.length > 1 && (
            <div className="w-60 shrink-0">
              <Select
                label="eBay account"
                options={[
                  { value: 'all', label: 'All eBay accounts' },
                  ...accounts.map((a) => ({ value: a.id, label: a.name })),
                ]}
                value={account ?? 'all'}
                onChange={(v) => {
                  setSearch(
                    { account: v === null || v === 'all' ? undefined : v, page: undefined },
                    true,
                  );
                }}
              />
            </div>
          )}
          <span className="ml-auto flex items-center gap-3">
            {q.data && <InboxAge page={q.data} />}
            {session?.user.isAdmin && (
              <Button
                icon={<MessageSquareText />}
                onClick={() => {
                  setEditing(true);
                }}
              >
                Saved replies
              </Button>
            )}
          </span>
        </ListToolbar>
      </div>
      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden rounded-card border border-border bg-card shadow-card lg:grid-cols-[380px_minmax(0,1fr)]">
        <div
          ref={list}
          className={cn(
            'min-h-0 overflow-y-auto lg:border-r lg:border-border',
            search.c !== undefined && 'max-lg:hidden',
          )}
        >
          {q.isError && !q.data ? (
            <ErrorState
              title="Messages could not load"
              body="The server did not answer. Try again; if it keeps failing, check Status."
              action={{ label: 'Try again', onClick: () => void q.refetch() }}
            />
          ) : !q.data ? (
            <LoadingRows rows={9} />
          ) : items.length === 0 ? (
            <NothingHere view={view} page={q.data} connected={accounts.length > 0} />
          ) : (
            <ul aria-label="Conversations">
              {items.map((c) => (
                <ConversationRow
                  key={c.id}
                  c={c}
                  active={c.id === search.c}
                  onOpen={() => {
                    setSearch({ c: c.id });
                  }}
                />
              ))}
            </ul>
          )}
        </div>
        {search.c === undefined ? (
          <div className="grid place-items-center overflow-y-auto max-lg:hidden">
            {items.length > 0 && <NoneOpen />}
          </div>
        ) : (
          <Thread
            key={search.c}
            id={search.c}
            onClose={() => {
              setSearch({ c: undefined });
            }}
          />
        )}
      </div>
      <div className={cn('shrink-0', search.c !== undefined && 'max-lg:hidden')}>
        <Pager
          page={page}
          size={size}
          total={q.data?.total ?? 0}
          totalCapped={q.data?.totalCapped ?? false}
          noun="conversations"
          onPage={(p) => {
            setSearch({ page: p === 1 ? undefined : p });
          }}
          onSize={(s) => {
            setSearch({ size: s === 50 ? undefined : s, page: undefined }, true);
          }}
        />
      </div>
      {editing && (
        <TemplatesDialog
          onClose={() => {
            setEditing(false);
          }}
        />
      )}
    </>
  );
}

/** The age is the oldest of the accounts shown; null while one of them has not been read. */
function InboxAge({ page }: { page: EbayConversationPage }) {
  if (page.updated_at !== null) return <DataAge at={page.updated_at} />;
  return page.items.length > 0 ? (
    <span className="text-xs text-ink-muted">One account is being read for the first time</span>
  ) : null;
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

function NoneOpen() {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
      <span className="mb-1 grid size-10 place-items-center rounded-full bg-surface text-ink-muted">
        <MessagesSquare className="size-5" aria-hidden />
      </span>
      <p className="text-sm font-medium">Choose a conversation</p>
      <p className="max-w-xs text-13 text-ink-muted">
        Messages are buyer data, so they load only when you open one, and each view is logged.
      </p>
    </div>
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
