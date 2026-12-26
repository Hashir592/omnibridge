/** The frame of an inbox: the views and filters, the list, and the open conversation beside it. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { MessagesSquare, MessageSquareText } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { Paged } from '../../auth/api.ts';
import { DataAge } from '../../components/DataAge.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { Button } from '../../kit/Button.tsx';
import { Select } from '../../kit/Select.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import type { PageSize } from '../../lib/paging.ts';
import { useFirstPageWhenEmpty } from '../finance/parts.tsx';
import { TemplatesDialog } from './reply-templates.tsx';

/** What an inbox keeps in the address: IDs and choices, never buyer text. */
export interface InboxSearch<V extends string> {
  view?: Exclude<V, 'open'> | undefined;
  account?: string | undefined;
  /** The open conversation. */
  c?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

interface InboxAnswer<C, V extends string> extends Paged<C> {
  view_counts: Record<V, { total: number; capped: boolean }>;
  updated_at: string | null;
}

export function InboxFrame<C extends { id: string }, V extends string>({
  channel,
  label,
  tabs,
  search,
  setSearch,
  read,
  row,
  empty,
  thread,
  neverRead,
}: {
  channel: 'ebay' | 'amazon';
  /** The channel's name. */
  label: string;
  tabs: Array<{ id: V | 'open'; label: string }>;
  search: InboxSearch<V>;
  setSearch: (patch: Partial<InboxSearch<V>>, replace?: boolean) => void;
  read: (q: {
    company_id: string | undefined;
    channel_account_id: string | undefined;
    view: V | 'open';
    page: number;
    limit: PageSize;
  }) => Promise<InboxAnswer<C, V | 'open'>>;
  row: (c: C, active: boolean, onOpen: () => void) => ReactNode;
  empty: (view: V | 'open', updatedAt: string | null, connected: boolean) => ReactNode;
  thread: (id: string, onClose: () => void) => ReactNode;
  /** Beside the filters when there are rows but no time of the last read. */
  neverRead: string;
}) {
  const { session, persona, companyId } = useAppState();
  const [editing, setEditing] = useState(false);
  const accounts = (session?.channelAccounts ?? []).filter(
    (a) => a.channel === channel && (companyId === 'all' || a.companyId === companyId),
  );
  // An account of another company than the one chosen above is no filter: the list shows all.
  const account = accounts.find((a) => a.id === search.account)?.id;
  const view: V | 'open' = search.view ?? 'open';
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const filter = {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: account,
    view,
  };
  const q = useQuery({
    queryKey: [`${channel}-conversations`, filter, persona, page, size],
    queryFn: () => read({ ...filter, page, limit: size }),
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
          phoneChips={
            account
              ? [
                  {
                    key: 'account',
                    label: accounts.find((a) => a.id === account)?.name ?? 'One account',
                    onRemove: () => {
                      setSearch({ account: undefined, page: undefined }, true);
                    },
                  },
                ]
              : []
          }
          views={
            <ViewTabs<V | 'open'>
              label="Message views"
              value={view}
              onChange={(v) => {
                setSearch(
                  { view: v === 'open' ? undefined : (v as Exclude<V, 'open'>), page: undefined },
                  true,
                );
              }}
              tabs={tabs.map((x) => ({ ...x, count: q.data?.view_counts[x.id] }))}
            />
          }
        >
          {accounts.length > 1 && (
            <div className="w-60 shrink-0">
              <Select
                label={`${label} account`}
                options={[
                  { value: 'all', label: `All ${label} accounts` },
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
            {q.data &&
              (q.data.updated_at !== null ? (
                <DataAge at={q.data.updated_at} />
              ) : (
                q.data.items.length > 0 && (
                  <span className="text-xs text-ink-muted">{neverRead}</span>
                )
              ))}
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
            empty(view, q.data.updated_at, accounts.length > 0)
          ) : (
            <ul aria-label="Conversations">
              {items.map((c) =>
                row(c, c.id === search.c, () => {
                  setSearch({ c: c.id });
                }),
              )}
            </ul>
          )}
        </div>
        {search.c === undefined ? (
          <div className="grid place-items-center overflow-y-auto max-lg:hidden">
            {items.length > 0 && <NoneOpen />}
          </div>
        ) : (
          thread(search.c, () => {
            setSearch({ c: undefined });
          })
        )}
      </div>
      <div className={cn('shrink-0', search.c !== undefined && 'max-lg:hidden')}>
        <Pager
          status={pagerStatus(q)}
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
