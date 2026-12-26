/**
 * What the Finance II screens share (T-0330): the rows behind a figure (FIN-2), the choice of days,
 * the account cells and filter, and what to know about the accounts the figures are read from.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { ConsoleError, type ApiReply } from '../../auth/api.ts';
import { ChannelLogo } from '../../components/channelLogos.tsx';
import { SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SignalLabel, StatusLabel } from '../../kit/Badge.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDateTime, formatPence } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import { figuresApi, type FigureRow, type FigureRows, type OrderRef } from './figures-api.ts';
import {
  lateText,
  RANGE_LABEL,
  rangeDays,
  rangeProblem,
  sourceNote,
  type RangeName,
  type RangeSearch,
} from './figures-rules.ts';
import { CompanyCell, InlineError, useCompanyFilter } from './parts.tsx';

const linkClass = 'text-brand-600 hover:underline';

export const useAdmin = (): boolean => useAppState().session?.user.isAdmin ?? false;

/**
 * A read under the 'finance' key, so every finance write refreshes it. A list keeps its old page
 * while the next one loads; `fresh` shows nothing instead, where old figures could be acted on.
 */
export function useFinance<T>(
  key: readonly unknown[],
  read: () => Promise<T>,
  { enabled = true, fresh = false }: { enabled?: boolean; fresh?: boolean } = {},
) {
  const { session, persona } = useAppState();
  return useQuery({
    queryKey: ['finance', ...key, persona],
    queryFn: read,
    enabled: !!session && enabled,
    retry: (n, e) => !(e instanceof ConsoleError && e.status === 404) && n < 2,
    ...(fresh ? {} : { placeholderData: keepPreviousData }),
  });
}

export const codeOf = (r: ApiReply<unknown>): string | undefined =>
  (r.body as { code?: string } | undefined)?.code;

/** The whole card when a read failed. */
export function LoadFailed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <ErrorState
      title={`${what} could not load`}
      body="The server did not answer. Try again."
      action={{ label: 'Try again', onClick: retry }}
    />
  );
}

/** One record's page when it did not load: gone (or another company's), or a failed read. */
export function Missing({
  error,
  what,
  retry,
}: {
  error: unknown;
  what: string;
  retry: () => void;
}) {
  return error instanceof ConsoleError && error.status === 404 ? (
    <EmptyState
      title={`This ${what} is not available`}
      body="It is gone, or it belongs to a company you cannot see."
    />
  ) : (
    <LoadFailed what={`The ${what}`} retry={retry} />
  );
}

/** The way back to the list a record's page belongs to. */
export function BackLink({
  to,
  children,
}: {
  to: '/finance/payouts' | '/finance/transfers';
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      className="-ml-1 inline-flex h-8 w-fit items-center gap-1 rounded-ctl px-1 text-13 text-ink-muted hover:text-ink"
    >
      <ChevronLeft className="size-4" aria-hidden /> {children}
    </Link>
  );
}

/* ---------- accounts ---------- */

export function useAccounts() {
  const { session } = useAppState();
  const company = useCompanyFilter();
  const all = (session?.channelAccounts ?? []).filter((a) => a.channel !== 'website');
  return {
    /** Of the company in the switcher, by name (EBAY-11: never by size). */
    accounts: all
      .filter((a) => company === undefined || a.companyId === company)
      .sort((a, b) => a.name.localeCompare(b.name)),
    account: (id: string | null) => session?.channelAccounts.find((a) => a.id === id),
  };
}

/** The account a list is filtered by; none when it belongs to another company than the switcher's. */
export function useAccountChoice(id: string | undefined): string | undefined {
  return useAccounts().accounts.some((a) => a.id === id) ? id : undefined;
}

export function AccountCell({ id }: { id: string }) {
  const a = useAccounts().account(id);
  if (!a) return <span className="text-13 text-ink-muted">An account that is gone</span>;
  return (
    <span className="flex min-w-0 items-center gap-2 text-13">
      <span aria-hidden className="grid size-[18px] shrink-0 place-items-center">
        <ChannelLogo channel={a.channel} />
      </span>
      <span className="truncate" title={a.name}>
        {a.name}
      </span>
    </span>
  );
}

const ALL = 'all';
export function AccountFilter({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (id: string | undefined) => void;
}) {
  const { accounts } = useAccounts();
  const chosen = useAccountChoice(value);
  return (
    <div className="w-52">
      <Select
        label="Channel account"
        options={[
          { value: ALL, label: 'All accounts' },
          ...accounts.map((a) => ({ value: a.id, label: a.name })),
        ]}
        value={chosen ?? ALL}
        onChange={(v) => {
          onChange(v === null || v === ALL ? undefined : v);
        }}
      />
    </div>
  );
}

/** First and last day of a list, both optional. */
export function DaysFilter({
  from,
  to,
  onChange,
}: {
  from: string | undefined;
  to: string | undefined;
  onChange: (patch: { from?: string | undefined; to?: string | undefined }) => void;
}) {
  return (
    <>
      {(
        [
          ['from', 'From', from],
          ['to', 'To', to],
        ] as const
      ).map(([key, label, value]) => (
        <Field key={key} label={label} className="flex-row items-center gap-2">
          <DatePicker
            value={value ?? null}
            onChange={(v) => {
              onChange({ [key]: v ?? undefined });
            }}
            {...(key === 'to' && from ? { min: from } : {})}
            {...(key === 'from' && to ? { max: to } : {})}
            className="w-36"
          />
        </Field>
      ))}
    </>
  );
}

/**
 * What is wrong or unfinished with the accounts the figures are read from; nothing when all work.
 * More than one note folds into a line, so the figures keep their room.
 */
export function SourceNotes({ companyId }: { companyId?: string }) {
  const filter = useCompanyFilter();
  const company = companyId ?? filter;
  const [open, setOpen] = useState(false);
  const admin = useAdmin();
  const { account } = useAccounts();
  const { data } = useFinance(['sources', company], () => figuresApi.sources(company));
  if (data === undefined) return null;
  const connect = (text: string) =>
    admin ? (
      <Link to="/connections" className={linkClass}>
        {text}
      </Link>
    ) : (
      'Ask an admin.'
    );
  if (data.length === 0)
    return (
      <p className="flex flex-wrap items-center gap-x-2 pt-1.5 text-13">
        <StatusLabel tone="info">No Amazon or eBay account is connected.</StatusLabel>
        {connect('Connect one')}
      </p>
    );
  const notes = data.flatMap((s) => {
    const note = sourceNote(s, formatDateTime);
    return note ? [{ id: s.channel_account_id, ...note }] : [];
  });
  if (notes.length === 0) return null;
  if (notes.length > 1 && !open)
    return (
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 pt-1.5 text-13">
        <StatusLabel tone={notes.some((n) => n.tone === 'warning') ? 'warning' : 'info'}>
          Figures are not complete for {notes.length} accounts:{' '}
          {notes.map((n) => account(n.id)?.name ?? 'an account').join(', ')}
        </StatusLabel>
        <button
          type="button"
          className={linkClass}
          onClick={() => {
            setOpen(true);
          }}
        >
          Show why
        </button>
      </p>
    );
  return (
    <ul aria-label="About the accounts" className="flex flex-col gap-1 pt-1.5">
      {notes.map((n) => (
        <li key={n.id} className="flex flex-wrap items-center gap-x-2 text-13">
          <StatusLabel tone={n.tone}>
            <span className="font-medium">{account(n.id)?.name ?? 'An account'}</span>
          </StatusLabel>
          <span className="text-ink-muted">{n.text}</span>
          {n.connect && connect('Connect it again')}
        </li>
      ))}
    </ul>
  );
}

/* ---------- days ---------- */

const RANGE_TABS = (
  ['last_month', 'this_month', 'last_quarter', 'last_12_months', 'custom'] as const
).map((id) => ({ id, label: RANGE_LABEL[id] }));

/** The days a P&L or a report covers, kept in the address. */
export function RangePicker({
  search,
  onChange,
}: {
  search: RangeSearch;
  onChange: (patch: RangeSearch) => void;
}) {
  const days = rangeDays(search);
  const problem = rangeProblem(days);
  const pick = (id: RangeName | 'last_month') => {
    onChange({
      range: id === 'last_month' ? undefined : id,
      from: id === 'custom' ? days.from : undefined,
      to: id === 'custom' ? days.to : undefined,
    });
  };
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <ViewTabs
        label="Period"
        tabs={RANGE_TABS}
        value={search.range ?? 'last_month'}
        onChange={pick}
      />
      {search.range === 'custom' && (
        <div className="flex flex-wrap items-center gap-3">
          <DaysFilter from={days.from} to={days.to} onChange={onChange} />
          {problem && <InlineError>{problem}</InlineError>}
        </div>
      )}
    </div>
  );
}

/* ---------- the rows behind a figure (FIN-2) ---------- */

export interface OpenFigure {
  title: string;
  /** For example the period and the company. */
  sub: string;
  key: readonly unknown[];
  read: (page: number, limit: PageSize) => Promise<FigureRows>;
}

/** An order number, linked when OmniBridge holds the order and this user has the Orders tab. */
export function OrderLink({ order }: { order: OrderRef }) {
  const { session } = useAppState();
  const text = <span className="ref">{order.order_ref}</span>;
  if (order.id === null) return <span title="OmniBridge does not hold this order">{text}</span>;
  if (!session?.tabs.includes('orders')) return text;
  return (
    <Link to="/orders/$orderId" params={{ orderId: order.id }} className={linkClass}>
      {text}
    </Link>
  );
}

function RowSource({ row }: { row: FigureRow }) {
  const { kind, id } = row.source;
  const text = row.reference ?? 'Open';
  if (kind === 'order' || kind === 'refund')
    return row.reference ? <OrderLink order={{ id, order_ref: row.reference }} /> : null;
  if (kind === 'expense')
    return (
      <Link to="/finance/expenses/$expenseId" params={{ expenseId: id }} className={linkClass}>
        {text}
      </Link>
    );
  if (kind === 'transfer')
    return (
      <Link to="/finance/transfers/$transferId" params={{ transferId: id }} className={linkClass}>
        <span className="ref">{text}</span>
      </Link>
    );
  return row.reference ? <span className="ref">{row.reference}</span> : null;
}

/** Marks a row carries on every screen: late (VQ-3) and Derived (FEE-2). */
export function RowMarks({ late, derived }: { late: string | null; derived?: boolean }) {
  return (
    <>
      {derived && <SignalLabel signal="Derived" title="Worked out from the fee type" />}
      {late && <span className="text-xs font-medium text-warning">{lateText(late)}</span>}
    </>
  );
}

export function FigureRowsDialog({ figure, onClose }: { figure: OpenFigure; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const [size, setSize] = useState<PageSize>(20);
  const q = useFinance(['rows', ...figure.key, page, size], () => figure.read(page, size));
  const d = q.data;
  return (
    <Dialog
      open
      size="xl"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={figure.title}
      description={
        <>
          {figure.sub}
          {d && (
            <>
              {' · '}
              <span className="num font-medium text-ink">{formatPence(d.total_pence)}</span> in all
            </>
          )}
        </>
      }
    >
      <div className="-mx-5 border-t border-divider">
        {q.isError ? (
          <LoadFailed what="The rows" retry={() => void q.refetch()} />
        ) : !d ? (
          <LoadingRows rows={5} />
        ) : d.items.length === 0 ? (
          <EmptyState title="No rows" body="Nothing in these dates counts on this line." />
        ) : (
          <>
            <SimpleTable
              label={`Rows of ${figure.title}`}
              head={[
                { label: 'Date' },
                { label: 'What' },
                { label: 'Reference' },
                { label: 'Company' },
                { label: 'Net', align: 'right' },
                { label: 'VAT', align: 'right' },
                { label: 'Counts as', align: 'right' },
              ]}
            >
              {d.items.map((r) => (
                <Tr key={r.id}>
                  <Td className="num whitespace-nowrap">{formatUkDate(r.dated_on)}</Td>
                  <Td>
                    <span className="flex flex-wrap items-center gap-x-2">
                      {r.label}
                      <RowMarks late={r.counted_on} derived={r.derived} />
                    </span>
                  </Td>
                  <Td>
                    <RowSource row={r} />
                  </Td>
                  <Td>
                    {r.channel_account_id ? (
                      <Stack
                        value={<AccountCell id={r.channel_account_id} />}
                        sub={<CompanyCell id={r.company_id} />}
                      />
                    ) : (
                      <CompanyCell id={r.company_id} />
                    )}
                  </Td>
                  <Td align="right">{formatPence(r.net_pence)}</Td>
                  <Td align="right">{formatPence(r.vat_pence)}</Td>
                  <Td align="right" className="font-medium">
                    {formatPence(r.amount_pence)}
                  </Td>
                </Tr>
              ))}
            </SimpleTable>
            <div className="px-5">
              <Pager
                status={pagerStatus(q)}
                page={page}
                size={size}
                total={d.total}
                totalCapped={d.totalCapped}
                noun="rows"
                onPage={setPage}
                onSize={(s) => {
                  setSize(s);
                  setPage(1);
                }}
              />
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** Choices one under the other, each with a line of explanation. */
export function RadioList<V extends string>({
  legend,
  options,
  value,
  onChange,
  disabled = false,
}: {
  legend: string;
  options: ReadonlyArray<{ value: V; label: string; text?: ReactNode }>;
  value: V | null;
  onChange: (v: V) => void;
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="flex flex-col gap-2.5" disabled={disabled}>
      <legend className="mb-2 text-13 font-medium">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="flex items-start gap-2 text-13">
          <input
            type="radio"
            name={name}
            checked={value === o.value}
            onChange={() => {
              onChange(o.value);
            }}
            className="mt-0.5 size-4 shrink-0 accent-brand-600"
          />
          <span>
            {o.label}
            {o.text && <span className="block text-xs text-ink-muted">{o.text}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** Reads every finance figure again, for example after somebody else's change. */
export function useRefresh() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ['finance'] });
}

/** After a write: every finance figure is read again, and a toast says what happened. */
export function useSaved() {
  const refresh = useRefresh();
  const toast = useToast();
  return (title: string) => {
    refresh();
    toast({ title, tone: 'success' });
  };
}

/** A file name without spaces: "finance-vat-2026-07-01-2026-09-30.csv". */
export const fileName = (what: string, from: string, to: string, ext: string): string =>
  `finance-${what}-${from}-${to}.${ext}`;
