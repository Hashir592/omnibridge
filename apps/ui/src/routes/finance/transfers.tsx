/** Transfers between the user's companies (ICT-1 to ICT-5): the list, and one with its history. */
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { ArrowRight, Download, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { saveFile } from '../../auth/api.ts';
import { Card, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { MoneyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { dayChips, ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDateTime, formatPence } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import {
  figuresApi,
  type Transfer,
  type TransferDetail,
  type TransferState,
  type TransferType,
} from './figures-api.ts';
import {
  BackLink,
  codeOf,
  DaysFilter,
  LoadFailed,
  Missing,
  useAdmin,
  useFinance,
  useRefresh,
  useSaved,
} from './figures-parts.tsx';
import {
  TRANSFER_ACTION,
  TRANSFER_STATE,
  TRANSFER_TYPE,
  TRANSFER_VAT,
  changeText,
} from './figures-rules.ts';
import {
  CompanyCell,
  FinancePageShell,
  FinanceShell,
  InlineError,
  ReasonDialog,
  useCompanies,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useSubmit,
} from './parts.tsx';
import { fieldLabel, refusalText } from './rules.ts';
import { TransferSheet } from './transfer-form.tsx';

export interface TransfersSearch {
  state?: TransferState | undefined;
  type?: TransferType | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const list = getRouteApi('/finance/transfers');
const one = getRouteApi('/finance/transfers/$transferId');

/** Who charges whom, on one line. */
function Between({ t }: { t: Transfer }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <CompanyCell id={t.from_company_id} />
      <ArrowRight className="size-3.5 shrink-0 text-ink-muted" aria-label="charges" />
      <CompanyCell id={t.to_company_id} />
    </span>
  );
}

function State({ state }: { state: TransferState }) {
  return <StatusLabel tone={TRANSFER_STATE[state].tone}>{TRANSFER_STATE[state].label}</StatusLabel>;
}

/** Confirm or Dismiss of a suggestion (ICT-5), for an admin. */
function Decision({ transfer: t }: { transfer: Transfer }) {
  const saved = useSaved();
  const refresh = useRefresh();
  const s = useSubmit<TransferDetail>();
  const [saying, setSaying] = useState<'confirm' | 'dismiss' | null>(null);
  const decide = (decision: 'confirm' | 'dismiss') => {
    setSaying(decision);
    void s.submit(
      () => figuresApi.decideDraft(t.id, t.version, decision),
      'The decision could not be saved. Try again.',
      () => {
        saved(decision === 'confirm' ? 'Transfer posted' : 'Suggestion dismissed');
      },
      (r) => {
        // Changed or decided by somebody else: read it again, so the next click is about what it is now.
        if (r.status === 409 || r.status === 404) refresh();
        return false;
      },
    );
  };
  return (
    <span className="flex flex-col gap-1">
      <span className="flex gap-1.5">
        <Button
          size="sm"
          variant="primary"
          busy={s.busy && saying === 'confirm'}
          disabled={s.busy}
          aria-label={`Confirm ${t.description}`}
          onClick={() => {
            decide('confirm');
          }}
        >
          Confirm
        </Button>
        <Button
          size="sm"
          busy={s.busy && saying === 'dismiss'}
          disabled={s.busy}
          aria-label={`Dismiss ${t.description}`}
          onClick={() => {
            decide('dismiss');
          }}
        >
          Dismiss
        </Button>
      </span>
      {s.refusal && <InlineError>{s.refusal}</InlineError>}
    </span>
  );
}

const VIEWS = ['current', 'draft', 'deleted', 'dismissed'] as const;

export function TransfersPage() {
  const { companies } = useCompanies();
  const [adding, setAdding] = useState(false);
  return (
    <FinanceShell
      actions={
        companies.length > 1 && (
          <Button
            variant="primary"
            icon={<Plus />}
            onClick={() => {
              setAdding(true);
            }}
          >
            New transfer
          </Button>
        )
      }
    >
      <TransferList />
      {adding && (
        <TransferSheet
          onClose={() => {
            setAdding(false);
          }}
        />
      )}
    </FinanceShell>
  );
}

function TransferList() {
  const search = list.useSearch();
  const navigate = useNavigate({ from: '/finance/transfers' });
  const admin = useAdmin();
  const company = useCompanyFilter();
  const { companies } = useCompanies();
  const page = search.page ?? 1;
  const size: PageSize = search.size ?? 50;
  const set = (patch: TransfersSearch) =>
    void navigate({
      search: (prev: TransfersSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const query = {
    company_id: company,
    state: search.state,
    type: search.type,
    from: search.from,
    to: search.to,
    page,
    limit: size,
  };
  const q = useFinance(['transfers', query], () => figuresApi.transfers(query));
  useFirstPageWhenEmpty(page, q.data, () => {
    set({});
  });
  const columns: Array<DataColumn<Transfer>> = [
    {
      id: 'date',
      header: 'Date',
      width: 116,
      cell: (t) => <span className="num text-13">{formatUkDate(t.transfer_date)}</span>,
    },
    {
      id: 'what',
      header: 'Transfer',
      width: 'minmax(230px,1.3fr)',
      cell: (t) => (
        <>
          <Link
            to="/finance/transfers/$transferId"
            params={{ transferId: t.id }}
            className="truncate text-13 leading-[18px] text-brand-600 hover:underline"
            title={t.description}
          >
            {t.description}
          </Link>
          <Sub>
            {t.reference && <span className="ref">{t.reference} · </span>}
            {TRANSFER_TYPE[t.type]}
          </Sub>
        </>
      ),
    },
    {
      id: 'between',
      header: 'Who charges whom',
      width: 'minmax(260px,1.2fr)',
      cell: (t) => <Between t={t} />,
    },
    {
      id: 'state',
      header: 'State',
      width: 200,
      cell: (t) =>
        t.state === 'draft' && admin ? <Decision transfer={t} /> : <State state={t.state} />,
    },
    {
      id: 'net',
      header: 'Net',
      width: 116,
      align: 'right',
      cell: (t) => <MoneyCell pence={t.net_pence} />,
    },
    {
      id: 'vat',
      header: 'VAT',
      width: 108,
      align: 'right',
      cell: (t) => <MoneyCell pence={t.vat_pence} />,
    },
    {
      id: 'gross',
      header: 'Gross',
      width: 120,
      align: 'right',
      cell: (t) => <MoneyCell pence={t.gross_pence} strong />,
    },
  ];
  const filtered = !!search.state || !!search.type || !!search.from || !!search.to;
  return (
    <>
      <ListToolbar
        phoneChips={[
          ...(search.type
            ? [
                {
                  key: 'type',
                  label: TRANSFER_TYPE[search.type],
                  onRemove: () => {
                    set({ type: undefined });
                  },
                },
              ]
            : []),
          ...dayChips(search, set),
        ]}
        views={
          <ViewTabs
            label="Transfer views"
            value={search.state === 'posted' ? 'current' : (search.state ?? 'current')}
            onChange={(v) => {
              set({ state: v === 'current' ? undefined : v });
            }}
            tabs={VIEWS.map((id) => ({
              id,
              label: {
                current: 'All',
                draft: 'Waiting',
                deleted: 'Deleted',
                dismissed: 'Dismissed',
              }[id],
              ...(id === 'draft' ? { count: q.data?.drafts } : {}),
            }))}
          />
        }
      >
        <div className="w-48">
          <Select
            label="Type"
            options={[
              { value: 'all', label: 'All types' },
              ...Object.entries(TRANSFER_TYPE).map(([value, label]) => ({ value, label })),
            ]}
            value={search.type ?? 'all'}
            onChange={(v) => {
              set({ type: v === null || v === 'all' ? undefined : (v as TransferType) });
            }}
          />
        </div>
        <DaysFilter from={search.from} to={search.to} onChange={set} />
      </ListToolbar>
      {search.state === 'draft' && (
        <p className="pb-2 text-13 text-ink-muted">
          OmniBridge suggests these for stock one company bought and another sold. They count
          nowhere until an admin confirms them.
        </p>
      )}
      <DataTable
        label="Transfers"
        rows={q.data?.items ?? []}
        rowId={(t) => t.id}
        columns={columns}
        rowOffset={(page - 1) * size}
        totalRows={q.data?.total ?? 0}
        scrollKey={JSON.stringify(query)}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="No transfers match"
              body="Nothing in these dates, or nothing in this view."
              action={{
                label: 'Show all transfers',
                onClick: () => {
                  set({ state: undefined, type: undefined, from: undefined, to: undefined });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No transfers yet"
              body={
                companies.length > 1
                  ? 'Write one when one of your companies charges another.'
                  : 'A transfer needs two companies, and you have access to one.'
              }
            />
          )
        }
        error={<LoadFailed what="Transfers" retry={() => void q.refetch()} />}
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="transfers"
        onPage={(p) => {
          set({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          set({ size: s === 50 ? undefined : s });
        }}
      />
    </>
  );
}

/* ---------- one transfer ---------- */

export function TransferDetailPage() {
  const { transferId } = one.useParams();
  const q = useFinance(['transfer', transferId], () => figuresApi.transfer(transferId), {
    fresh: true,
  });
  return (
    <FinancePageShell>
      <BackLink to="/finance/transfers">Back to transfers</BackLink>
      {q.data ? (
        <Detail transfer={q.data} />
      ) : (
        <Card>
          {q.isError ? (
            <Missing error={q.error} what="transfer" retry={() => void q.refetch()} />
          ) : (
            <LoadingRows rows={6} />
          )}
        </Card>
      )}
    </FinancePageShell>
  );
}

function Detail({ transfer: t }: { transfer: TransferDetail }) {
  const admin = useAdmin();
  const [open, setOpen] = useState<'edit' | 'delete' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const close = () => {
    setOpen(null);
  };
  const live = t.state === 'posted' || t.state === 'draft';
  const download = async (version: number) => {
    setProblem(null);
    try {
      const r = await figuresApi.transferPdf(t.id, version);
      if (r.ok) saveFile(r.body as Blob, `${t.reference ?? 'transfer'}-v${String(version)}.pdf`);
      else setProblem(refusalText(r, 'The PDF could not be read. Try again.'));
    } catch {
      setProblem('The server did not answer. Try again.');
    }
  };
  return (
    <>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-lg leading-6 font-semibold break-words">{t.description}</h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-13 text-ink-muted">
            <State state={t.state} />
            {t.reference && <span className="ref">{t.reference}</span>}
            <span>{TRANSFER_TYPE[t.type]}</span>
            <span className="num">{formatUkDate(t.transfer_date)}</span>
            <Between t={t} />
          </div>
        </div>
        {admin && live && (
          <div className="ml-auto flex flex-wrap items-start gap-2">
            {t.state === 'draft' && <Decision transfer={t} />}
            <Button
              size={t.state === 'draft' ? 'sm' : 'md'}
              icon={<Pencil />}
              onClick={() => {
                setOpen('edit');
              }}
            >
              Change
            </Button>
            {t.state === 'posted' && (
              <Button
                variant="danger"
                icon={<Trash2 />}
                onClick={() => {
                  setOpen('delete');
                }}
              >
                Delete
              </Button>
            )}
          </div>
        )}
      </div>
      {t.state !== 'posted' && (
        <p className="text-13 text-ink-muted">
          {t.state === 'draft'
            ? 'A suggestion. It counts nowhere until an admin confirms it.'
            : 'It counts nowhere.'}
        </p>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Card title="Lines">
          <SimpleTable
            label="Transfer lines"
            head={[{ label: 'Description' }, { label: 'VAT' }, { label: 'Net', align: 'right' }]}
          >
            {t.lines.map((l, i) => (
              <Tr key={i} className="h-11">
                <Td>{l.description}</Td>
                <Td className="text-ink-muted">{TRANSFER_VAT[l.vat_treatment]}</Td>
                <Td align="right">{formatPence(l.net_pence)}</Td>
              </Tr>
            ))}
          </SimpleTable>
          <dl className="num ml-auto flex w-full max-w-sm flex-col gap-1.5 border-t border-divider px-5 py-4 text-13">
            {t.vat_groups.map((g) => (
              <Sum
                key={g.vat_treatment}
                label={`${TRANSFER_VAT[g.vat_treatment]} on ${formatPence(g.net_pence)}`}
                pence={g.vat_pence}
              />
            ))}
            <Sum label="Net" pence={t.net_pence} />
            <Sum label="VAT" pence={t.vat_pence} />
            <Sum label="Gross" pence={t.gross_pence} strong />
          </dl>
        </Card>
        <div className="flex min-w-0 flex-col gap-4">
          {t.pdf_versions.length > 0 && (
            <Card title="PDF">
              <ul className="px-5 py-1.5">
                {t.pdf_versions.map((v, i) => (
                  <li
                    key={v.version}
                    className="flex items-center justify-between gap-3 border-b border-divider py-2 text-13 last:border-0"
                  >
                    <span>
                      Version {v.version}
                      {i === 0 && t.pdf_versions.length > 1 && (
                        <span className="text-ink-muted"> (newest)</span>
                      )}
                      <span className="num block text-xs text-ink-muted">
                        {formatDateTime(v.created_at)}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Download />}
                      aria-label={`Download version ${String(v.version)}`}
                      onClick={() => void download(v.version)}
                    >
                      Download
                    </Button>
                  </li>
                ))}
              </ul>
              {problem && (
                <div className="px-5 pb-4">
                  <InlineError>{problem}</InlineError>
                </div>
              )}
            </Card>
          )}
          <Card title="History">
            <ol aria-label="History" className="px-5 py-1.5">
              {t.history.map((h, i) => (
                <li
                  key={`${h.at}-${String(i)}`}
                  className="border-b border-divider py-2.5 text-13 last:border-0"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{TRANSFER_ACTION[h.action]}</span>
                    <span className="text-ink-muted">by {h.user_name ?? 'OmniBridge'}</span>
                    <span className="num ml-auto text-xs text-ink-muted">
                      {formatDateTime(h.at)}
                    </span>
                  </div>
                  {h.reason && <Line label="Reason">{h.reason}</Line>}
                  {h.action === 'edited' &&
                    h.changes.map((c) => (
                      <Line key={c.field} label={fieldLabel(c.field)}>
                        {changeText(c.field, c.before)} to {changeText(c.field, c.after)}
                      </Line>
                    ))}
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </div>
      {open === 'edit' && <TransferSheet transfer={t} onClose={close} />}
      {open === 'delete' && <DeleteDialog transfer={t} onClose={close} />}
    </>
  );
}

function Sum({ label, pence, strong }: { label: string; pence: number; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-6">
      <dt className={strong ? 'font-semibold' : 'text-ink-muted'}>{label}</dt>
      <dd className={strong ? 'font-semibold' : ''}>{formatPence(pence)}</dd>
    </div>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="mt-1 break-words text-ink-muted">
      {label}: <span className="text-ink">{children}</span>
    </p>
  );
}

function DeleteDialog({ transfer: t, onClose }: { transfer: TransferDetail; onClose: () => void }) {
  const saved = useSaved();
  const refresh = useRefresh();
  const s = useSubmit<TransferDetail>();
  const [again, setAgain] = useState(false);
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Delete this transfer?"
      description={`${t.reference ?? t.description}, ${formatPence(t.gross_pence)}, stops counting for both companies. The record and its history stay.`}
      confirmLabel="Delete transfer"
      kept="The transfer’s history keeps it for good."
      busy={s.busy}
      refusal={
        again
          ? 'Somebody else changed this transfer. Check the new figures, then delete it again.'
          : (s.refusal ?? s.errors.reason ?? null)
      }
      onConfirm={(reason) => {
        setAgain(false);
        void s.submit(
          () => figuresApi.deleteTransfer(t.id, t.version, reason),
          'The transfer could not be deleted. Try again.',
          () => {
            saved('Transfer deleted');
            onClose();
          },
          (r) => {
            if (codeOf(r) !== 'version_conflict') return false;
            refresh();
            setAgain(true);
            return true;
          },
        );
      }}
    />
  );
}
