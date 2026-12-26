import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Download, Lock } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useCompanyNames } from '../app/companies.ts';
import { useAppState } from '../app/session.tsx';
import { auditApi, connectionsApi, saveFile, usersApi, type AuditEvent } from '../auth/api.ts';
import { DetailRow, PageHeader } from '../components/Card.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Button } from '../kit/Button.tsx';
import { Combobox } from '../kit/Combobox.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { Sheet } from '../kit/Dialog.tsx';
import { Select } from '../kit/Select.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { useToast } from '../kit/Toast.tsx';
import { DateCell, EmptyCell, Sub } from '../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../kit/table/DataTable.tsx';
import { dayChips, ListToolbar } from '../kit/table/Toolbar.tsx';
import { formatDateTime, formatInt, londonDayKey } from '../lib/format.ts';
import {
  ACTION_LABEL,
  RECORD_LABEL,
  actionLabel,
  auditFilter,
  changeValues,
  changes,
  isAction,
  isRecord,
  recordLabel,
  whoText,
  type AuditNames,
  type AuditSearch,
} from './audit-rules.ts';

const route = getRouteApi('/audit-log');
const options = (labels: Record<string, string>) =>
  Object.entries(labels)
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
const ACTIONS = options(ACTION_LABEL);
const RECORDS = [{ value: 'all', label: 'Every record' }, ...options(RECORD_LABEL)];

/** The name of the record an event is about, where the app knows one; else its id. */
function recordName(e: AuditEvent, names: AuditNames): string | null {
  const id = e.entity_id;
  if (id === null) return null;
  if (e.entity_type === 'user' || e.entity_type === 'membership') return names.user(id) ?? id;
  return e.entity_type === 'channel_account' ? (names.account(id) ?? id) : id;
}

function columns(names: AuditNames, onOpen: (e: AuditEvent) => void): DataColumn<AuditEvent>[] {
  return [
    { id: 'at', header: 'When', width: 120, cell: (e) => <DateCell iso={e.occurred_at} /> },
    {
      id: 'user',
      header: 'Who',
      width: 168,
      cell: (e) => (
        <>
          <span className="truncate text-13 leading-[18px] font-medium">{whoText(e)}</span>
          {e.ip && <Sub className="ref">{e.ip}</Sub>}
        </>
      ),
    },
    {
      id: 'action',
      header: 'Action',
      width: 232,
      cell: (e) => (
        <button
          className="truncate text-left text-13 text-ink hover:text-brand-600 hover:underline"
          onClick={() => {
            onOpen(e);
          }}
        >
          {actionLabel(e.action)}
        </button>
      ),
    },
    {
      id: 'record',
      header: 'Record',
      width: 220,
      cell: (e) => {
        const name = recordName(e, names);
        return (
          <>
            <span className="truncate text-13 leading-[18px]">{recordLabel(e.entity_type)}</span>
            {name && <Sub>{name}</Sub>}
          </>
        );
      },
    },
    {
      id: 'change',
      header: 'Before → after',
      width: 'minmax(220px,1fr)',
      cell: (e) => {
        const list = changes(e, names).map((c) => `${c.label}: ${changeValues(c)}`);
        return list.length > 0 || e.reason ? (
          <>
            {list.length > 0 && (
              <span className="num truncate text-13 leading-[18px]">{list.join(' · ')}</span>
            )}
            {e.reason && <Sub>Reason: {e.reason}</Sub>}
          </>
        ) : (
          <EmptyCell label="No change recorded" />
        );
      },
    },
  ];
}

export function AuditLogPage() {
  return (
    <TabGate tab="admin">
      <AuditLog />
    </TabGate>
  );
}

/** AUD-4: view, filter and export the log, on GET /audit-events. Nobody can change it. */
function AuditLog() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/audit-log' });
  const { session, persona } = useAppState();
  const toast = useToast();
  const company = useCompanyNames();
  const [open, setOpen] = useState<AuditEvent | null>(null);
  const setSearch = (patch: Partial<AuditSearch>) =>
    void navigate({ search: (prev: AuditSearch) => ({ ...prev, ...patch }), replace: true });
  const clearAll = () => void navigate({ search: {}, replace: true });

  const members = useQuery({
    queryKey: ['users', persona],
    queryFn: usersApi.list,
    enabled: !!session,
  });
  const people = (members.data ?? []).filter((u) => u.state === 'active');
  // The session leaves out carriers and removed accounts, and the log is about those too.
  const connections = useQuery({
    queryKey: ['connections', persona],
    queryFn: connectionsApi.list,
    enabled: !!session,
  });
  const names: AuditNames = {
    company: (id) => company(id)?.name,
    account: (id) => connections.data?.items.find((a) => a.id === id)?.display_name,
    user: (id) => people.find((u) => u.id === id)?.name,
  };
  const filter = auditFilter(search);
  const q = useInfiniteQuery({
    queryKey: ['audit', persona, filter],
    queryFn: ({ pageParam }) => auditApi.list(filter, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!session,
  });
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const filtered = Object.keys(filter).length > 0;

  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      const r = await auditApi.exportCsv(filter);
      if (!r.ok) throw new Error(String(r.status));
      saveFile(r.body as Blob, `audit-log-${londonDayKey()}.csv`);
    } catch {
      toast({
        title: 'The export could not be downloaded',
        description: 'Narrow the dates, then try again.',
        tone: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex h-full flex-col px-4 py-2 lg:px-6">
      <PageHeader
        title="Audit Log"
        sub={
          <span className="flex items-center gap-1.5">
            <Lock className="size-3.5" aria-hidden /> Append-only. Nobody can edit or delete an
            entry. Kept for 6 years. Times are UK time.
          </span>
        }
        actions={
          <Button icon={<Download />} busy={exporting} onClick={() => void exportCsv()}>
            Export CSV
          </Button>
        }
      />
      <ListToolbar
        phoneChips={[
          ...(search.user
            ? [
                {
                  key: 'user',
                  label: 'Who: ' + (names.user(search.user) ?? 'One user'),
                  onRemove: () => {
                    setSearch({ user: undefined });
                  },
                },
              ]
            : []),
          ...(search.action
            ? [
                {
                  key: 'action',
                  label: 'Action: ' + ACTION_LABEL[search.action],
                  onRemove: () => {
                    setSearch({ action: undefined });
                  },
                },
              ]
            : []),
          ...(search.record
            ? [
                {
                  key: 'record',
                  label: 'Record: ' + RECORD_LABEL[search.record],
                  onRemove: () => {
                    setSearch({ record: undefined });
                  },
                },
              ]
            : []),
          ...dayChips(search, setSearch),
        ]}
      >
        <div className="w-44 shrink-0">
          <Select
            label="Who"
            options={[
              { value: 'all', label: 'Everyone' },
              ...people.map((u) => ({ value: u.id, label: u.name })),
            ]}
            value={search.user ?? 'all'}
            onChange={(v) => {
              setSearch({ user: v && v !== 'all' ? v : undefined });
            }}
          />
        </div>
        <Combobox
          label="Action"
          className="w-56 shrink-0"
          placeholder="Any action"
          options={ACTIONS}
          value={search.action ?? null}
          onChange={(v) => {
            setSearch({ action: isAction(v) ? v : undefined });
          }}
        />
        <div className="w-44 shrink-0">
          <Select
            label="Record"
            options={RECORDS}
            value={search.record ?? 'all'}
            onChange={(v) => {
              setSearch({ record: isRecord(v) ? v : undefined });
            }}
          />
        </div>
        <span className="flex items-center gap-2 text-13 text-ink-muted max-md:flex-wrap">
          From
          <DatePicker
            className="w-36"
            value={search.from ?? null}
            {...(search.to ? { max: search.to } : {})}
            onChange={(v) => {
              setSearch({ from: v ?? undefined });
            }}
          />
          to
          <DatePicker
            className="w-36"
            value={search.to ?? null}
            {...(search.from ? { min: search.from } : {})}
            onChange={(v) => {
              setSearch({ to: v ?? undefined });
            }}
          />
        </span>
        {filtered && (
          <button onClick={clearAll} className="text-xs text-brand-600 hover:underline">
            Clear filters
          </button>
        )}
      </ListToolbar>
      <DataTable
        label="Audit log"
        rows={rows}
        rowId={(e) => e.id}
        columns={columns(names, setOpen)}
        scrollKey={JSON.stringify(filter)}
        status={q.isError && rows.length === 0 ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="No entries match these filters"
              body="Widen the dates or clear a filter."
              action={{ label: 'Clear filters', onClick: clearAll }}
            />
          ) : (
            <EmptyState
              title="Nothing is logged yet"
              body="Sign-ins, changes and exports appear here as they happen."
            />
          )
        }
        error={
          <ErrorState
            title="The audit log could not load"
            body="The server did not answer. Try again."
            action={{ label: 'Try again', onClick: () => void q.refetch() }}
          />
        }
      />
      <div className="flex h-11 shrink-0 items-center gap-3 text-13 text-ink-muted">
        {/* The route gives no total, so this counts only what is on screen. */}
        <span className="num" role="status">
          {rows.length > 0 && `${formatInt(rows.length)} shown`}
        </span>
        {q.hasNextPage && (
          <Button size="sm" busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            Show more
          </Button>
        )}
        {q.isFetchNextPageError && <span role="alert">The next entries did not load.</span>}
      </div>
      <EventSheet
        event={open}
        names={names}
        onClose={() => {
          setOpen(null);
        }}
      />
    </div>
  );
}

/** Every value of one entry in full: the table row cuts long ones short. */
function EventSheet({
  event: e,
  names,
  onClose,
}: {
  event: AuditEvent | null;
  names: AuditNames;
  onClose: () => void;
}) {
  return (
    <Sheet
      open={e !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={e ? actionLabel(e.action) : 'Entry'}
      description="One audit log entry. It cannot be changed."
    >
      {e && (
        <dl>
          <DetailRow label="When">{formatDateTime(e.occurred_at)}</DetailRow>
          <DetailRow label="Who">{whoText(e)}</DetailRow>
          <DetailRow label="IP address">{e.ip ?? 'None recorded'}</DetailRow>
          <DetailRow label="Record">{recordLabel(e.entity_type)}</DetailRow>
          {e.entity_id && (
            <DetailRow label="Record name or ID">
              <span className="break-all">{recordName(e, names)}</span>
            </DetailRow>
          )}
          {e.reason && <DetailRow label="Reason">{e.reason}</DetailRow>}
          {changes(e, names).map((c) => (
            <DetailRow key={c.field} label={c.label}>
              <span className="break-words">{changeValues(c)}</span>
            </DetailRow>
          ))}
        </dl>
      )}
    </Sheet>
  );
}
