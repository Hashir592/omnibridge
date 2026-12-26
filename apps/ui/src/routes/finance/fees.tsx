/**
 * Channel fees (FEE-1 to FEE-3) in three views: every fee, how each fee type is counted for VAT, and
 * the VAT counted beside the channel's own invoice. A fee type nobody decided claims no VAT.
 */
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Lock } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { EmptyCell, MoneyCell, NumberCell, Sub, TwoLine } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { FilterChips, dayChips, ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { CHANNEL } from '../../components/badges.tsx';
import { formatUkDate, monthLabel } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import {
  figuresApi,
  type ChannelFee,
  type ChannelInvoiceVat,
  type FeeTreatment,
  type FeeType,
  type FeeVatSource,
} from './figures-api.ts';
import {
  AccountCell,
  AccountFilter,
  DaysFilter,
  LoadFailed,
  OrderLink,
  RadioList,
  RowMarks,
  SourceNotes,
  useAccountChoice,
  useAccounts,
  useAdmin,
  useFinance,
  useSaved,
} from './figures-parts.tsx';
import { feeTypeText, TREATMENT_LABEL, signedPence, signedPounds } from './figures-rules.ts';
import {
  CompanyCell,
  FinanceShell,
  InlineError,
  Totals,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useSubmit,
} from './parts.tsx';

export interface FeesSearch {
  view?: 'types' | 'invoices' | undefined;
  account?: string | undefined;
  type?: string | undefined;
  vat?: FeeVatSource | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/finance/fees');

function useFeesSearch() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/fees' });
  return {
    search,
    page: search.page ?? 1,
    size: search.size ?? 50,
    /** Any other change goes back to page 1. */
    set: (patch: FeesSearch) =>
      void navigate({
        search: (prev: FeesSearch) => ({ ...prev, page: undefined, ...patch }),
        replace: !('page' in patch),
      }),
  };
}

const useFeeTypes = () => useFinance(['fee-types'], figuresApi.feeTypes);

export function FeesPage() {
  const { search, set } = useFeesSearch();
  const [deciding, setDeciding] = useState<FeeType | null>(null);
  const undecided = useFeeTypes().data?.undecided;
  const views = (
    <ViewTabs
      label="Fee views"
      value={search.view ?? 'fees'}
      onChange={(v) => {
        set({
          view: v === 'fees' ? undefined : v,
          type: undefined,
          vat: undefined,
          from: undefined,
          to: undefined,
        });
      }}
      tabs={[
        { id: 'fees', label: 'All fees' },
        {
          id: 'types',
          label: undecided ? 'Fee types to decide' : 'Fee types',
          count: undecided,
          alarm: true,
        },
        { id: 'invoices', label: 'Channel invoices' },
      ]}
    />
  );
  return (
    <FinanceShell>
      <SourceNotes />
      {search.view === 'types' ? (
        <Types views={views} onDecide={setDeciding} />
      ) : search.view === 'invoices' ? (
        <Invoices views={views} />
      ) : (
        <Fees views={views} onDecide={setDeciding} />
      )}
      {deciding && (
        <DecideDialog
          type={deciding}
          onClose={() => {
            setDeciding(null);
          }}
        />
      )}
    </FinanceShell>
  );
}

/* ---------- every fee ---------- */

const VAT_SOURCE: Record<FeeVatSource, string> = {
  channel: 'VAT given by the channel',
  derived: 'VAT derived',
  undecided: 'Not decided',
};

function feeColumns(decide: ((typeId: string) => void) | null): Array<DataColumn<ChannelFee>> {
  return [
    {
      id: 'date',
      header: 'Charged',
      width: 128,
      cell: (f) => <span className="num text-13">{formatUkDate(f.charged_on)}</span>,
    },
    {
      id: 'type',
      header: 'Fee',
      width: 'minmax(210px,1.2fr)',
      cell: (f) => (
        <>
          <span className="truncate text-13 leading-[18px]" title={f.fee_type.label}>
            {f.fee_type.label}
          </span>
          {(f.gross_pence < 0 || f.counted_on) && (
            <span className="flex items-center gap-2 text-xs leading-4 text-ink-muted">
              {f.gross_pence < 0 && 'Given back'}
              <RowMarks late={f.counted_on} />
            </span>
          )}
        </>
      ),
    },
    {
      id: 'account',
      header: 'Channel account',
      width: 'minmax(190px,1fr)',
      cell: (f) => (
        <>
          <AccountCell id={f.channel_account_id} />
          <Sub>
            <CompanyCell id={f.company_id} />
          </Sub>
        </>
      ),
    },
    {
      id: 'order',
      header: 'Order',
      width: 190,
      cell: (f) =>
        f.order ? (
          <span className="truncate text-13">
            <OrderLink order={f.order} />
          </span>
        ) : (
          <EmptyCell label="Not for one order" />
        ),
    },
    {
      id: 'counted',
      header: 'VAT treatment',
      width: 'minmax(250px,1fr)',
      cell: (f) =>
        f.vat_source === 'undecided' ? (
          <span className="flex min-w-0 items-center gap-2">
            <StatusLabel tone="warning">No VAT claimed</StatusLabel>
            {decide && (
              <Button
                size="sm"
                aria-label={`Decide ${f.fee_type.label}`}
                onClick={() => {
                  decide(f.fee_type.id);
                }}
              >
                Decide
              </Button>
            )}
          </span>
        ) : (
          <>
            <span className="flex items-center gap-2 text-13 leading-[18px]">
              {f.treatment ? TREATMENT_LABEL[f.treatment] : 'As the channel says'}
              <RowMarks late={null} derived={f.vat_source === 'derived'} />
            </span>
            {f.reverse_charge_vat_pence !== 0 && (
              <Sub className="num">
                {formatPence(f.reverse_charge_vat_pence)} owed and claimed at once
              </Sub>
            )}
          </>
        ),
    },
    {
      id: 'net',
      header: 'Net',
      width: 104,
      align: 'right',
      cell: (f) => <MoneyCell pence={f.net_pence} />,
    },
    {
      id: 'vat',
      header: 'VAT',
      width: 96,
      align: 'right',
      cell: (f) => <MoneyCell pence={f.vat_pence} />,
    },
    {
      id: 'gross',
      header: 'Gross',
      width: 112,
      align: 'right',
      cell: (f) => <MoneyCell pence={f.gross_pence} strong />,
    },
  ];
}

function Fees({ views, onDecide }: { views: ReactNode; onDecide: (t: FeeType) => void }) {
  const { search, page, size, set } = useFeesSearch();
  const admin = useAdmin();
  const { account } = useAccounts();
  const company = useCompanyFilter();
  const types = useFeeTypes().data?.items ?? [];
  const accountId = useAccountChoice(search.account);
  const query = {
    company_id: company,
    channel_account_id: accountId,
    fee_type_id: search.type,
    vat_source: search.vat,
    from: search.from,
    to: search.to,
    page,
    limit: size,
  };
  const q = useFinance(['fees', query], () => figuresApi.fees(query));
  useFirstPageWhenEmpty(page, q.data, () => {
    set({});
  });
  const chips = [
    ...(accountId
      ? [
          {
            key: 'account',
            label: account(accountId)?.name ?? 'One account',
            onRemove: () => {
              set({ account: undefined });
            },
          },
        ]
      : []),
    ...(search.type
      ? [
          {
            key: 'type',
            label: types.find((t) => t.id === search.type)?.label ?? 'One fee type',
            onRemove: () => {
              set({ type: undefined });
            },
          },
        ]
      : []),
    ...(search.vat
      ? [
          {
            key: 'vat',
            label: VAT_SOURCE[search.vat],
            onRemove: () => {
              set({ vat: undefined });
            },
          },
        ]
      : []),
  ];
  const filtered = chips.length > 0 || !!search.from || !!search.to;
  const clear = () => {
    set({
      account: undefined,
      type: undefined,
      vat: undefined,
      from: undefined,
      to: undefined,
    });
  };
  const totals = q.data?.totals;
  return (
    <>
      <ListToolbar filterCount={chips.length} phoneChips={dayChips(search, set)} views={views}>
        <AccountFilter
          value={search.account}
          onChange={(id) => {
            set({ account: id });
          }}
        />
        <DaysFilter from={search.from} to={search.to} onChange={set} />
      </ListToolbar>
      <FilterChips chips={chips} onClearAll={clear} />
      <DataTable
        label="Fees"
        rows={q.data?.items ?? []}
        rowId={(f) => f.id}
        columns={feeColumns(
          admin
            ? (id) => {
                const t = types.find((x) => x.id === id);
                if (t) onDecide(t);
              }
            : null,
        )}
        rowOffset={(page - 1) * size}
        totalRows={q.data?.total ?? 0}
        scrollKey={JSON.stringify(query)}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="Nothing in these dates"
              body="No fees match these filters."
              action={{ label: 'Clear filters', onClick: clear }}
            />
          ) : (
            <EmptyState
              title="No fees yet"
              body="Fees appear by themselves once an Amazon or eBay account is read."
            />
          )
        }
        error={<LoadFailed what="Fees" retry={() => void q.refetch()} />}
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="fees"
        totals={
          totals && (
            <Totals
              label="All matching"
              items={[
                ['Net', totals.net_pence],
                ['VAT', totals.vat_pence],
                ['Gross', totals.gross_pence],
                ...(totals.reverse_charge_vat_pence !== 0
                  ? [['Reverse charge, apart', totals.reverse_charge_vat_pence] as const]
                  : []),
              ]}
            />
          )
        }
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

/* ---------- fee types (FEE-2) ---------- */

function Types({ views, onDecide }: { views: ReactNode; onDecide: (t: FeeType) => void }) {
  const { set } = useFeesSearch();
  const admin = useAdmin();
  const q = useFeeTypes();
  const columns: Array<DataColumn<FeeType>> = [
    {
      id: 'label',
      header: 'Fee type',
      width: 'minmax(240px,1.4fr)',
      cell: (t) => <TwoLine value={t.label} sub={CHANNEL[t.provider].label} />,
    },
    {
      id: 'counted',
      header: 'VAT treatment',
      width: 'minmax(240px,1.2fr)',
      cell: (t) =>
        t.treatment === null ? (
          <>
            <StatusLabel tone="warning">Not decided</StatusLabel>
            <Sub className="pl-[22px]">No VAT is claimed on it</Sub>
          </>
        ) : (
          <TwoLine
            value={feeTypeText(t)}
            sub={
              t.decided_by === 'admin' && t.decided_at
                ? `Decided by an admin on ${formatUkDate(t.decided_at.slice(0, 10))}`
                : 'OmniBridge’s own choice'
            }
          />
        ),
    },
    {
      id: 'fees',
      header: 'Fees',
      width: 88,
      align: 'right',
      cell: (t) => <NumberCell value={t.fee_count} />,
    },
    {
      id: 'gross',
      header: 'Gross',
      width: 128,
      align: 'right',
      cell: (t) => <MoneyCell pence={t.gross_pence} />,
    },
    {
      id: 'last',
      header: 'Last charged',
      width: 128,
      cell: (t) =>
        t.last_charged_on ? (
          <span className="num text-13">{formatUkDate(t.last_charged_on)}</span>
        ) : (
          <EmptyCell label="Never charged" />
        ),
    },
    {
      id: 'actions',
      header: 'Actions',
      width: admin ? 200 : 110,
      cell: (t) => (
        <span className="flex items-center gap-1">
          {admin && (
            <Button
              size="sm"
              variant={t.treatment === null ? 'primary' : 'secondary'}
              aria-label={`${t.treatment === null ? 'Decide' : 'Change'} ${t.label}`}
              onClick={() => {
                onDecide(t);
              }}
            >
              {t.treatment === null ? 'Decide' : 'Change'}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Show the fees of ${t.label}`}
            onClick={() => {
              set({ view: undefined, type: t.id });
            }}
          >
            Show fees
          </Button>
        </span>
      ),
    },
  ];
  return (
    <>
      <ListToolbar views={views} collapsible={false}>
        <span className="text-13 text-ink-muted">
          {admin
            ? 'Say how each kind of fee is counted for VAT. Undecided ones come first.'
            : 'An admin decides how each kind of fee is counted for VAT.'}
        </span>
      </ListToolbar>
      <DataTable
        label="Fee types"
        rows={q.data?.items ?? []}
        rowId={(t) => t.id}
        columns={columns}
        totalRows={q.data?.items.length ?? 0}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={<EmptyState title="No fee types yet" body="They appear with the first fee." />}
        error={<LoadFailed what="Fee types" retry={() => void q.refetch()} />}
      />
    </>
  );
}

function DecideDialog({ type: t, onClose }: { type: FeeType; onClose: () => void }) {
  const [treatment, setTreatment] = useState<FeeTreatment | null>(t.treatment);
  const [inside, setInside] = useState<'yes' | 'no' | null>(
    t.amount_includes_vat === null ? null : t.amount_includes_vat ? 'yes' : 'no',
  );
  const saved = useSaved();
  const s = useSubmit<FeeType>();
  const ready = treatment !== null && (treatment !== 'uk_vat' || inside !== null);
  const save = () => {
    if (treatment === null) return;
    void s.submit(
      () =>
        figuresApi.setFeeType(
          t.id,
          treatment === 'uk_vat'
            ? { treatment, amount_includes_vat: inside === 'yes' }
            : { treatment },
        ),
      'The decision could not be saved. Try again.',
      () => {
        saved('Fee type saved');
        onClose();
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={t.label}
      description={`A ${CHANNEL[t.provider].label} fee. How is it counted for VAT?`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={s.busy} disabled={!ready} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <RadioList
          legend="VAT treatment"
          value={treatment}
          onChange={setTreatment}
          options={[
            { value: 'uk_vat', label: TREATMENT_LABEL.uk_vat, text: 'The VAT is claimed back' },
            {
              value: 'reverse_charge',
              label: TREATMENT_LABEL.reverse_charge,
              text: 'Invoiced from abroad: the VAT is owed and claimed at once',
            },
            { value: 'no_vat', label: TREATMENT_LABEL.no_vat, text: 'Nothing is claimed' },
          ]}
        />
        {treatment === 'uk_vat' && (
          <RadioList
            legend="Does the channel’s amount include the VAT?"
            value={inside}
            onChange={setInside}
            options={[
              { value: 'yes', label: 'Yes', text: '£12.00 is £10.00 and £2.00 VAT' },
              { value: 'no', label: 'No', text: '£12.00 gets £2.40 VAT on top' },
            ]}
          />
        )}
        <p className="border-t border-divider pt-3 text-13 text-ink-muted">
          This also changes past fees of this type, in every VAT period that is not filed.
        </p>
        {(s.refusal ?? Object.values(s.errors)[0]) && (
          <InlineError>{s.refusal ?? Object.values(s.errors)[0]}</InlineError>
        )}
      </div>
    </Dialog>
  );
}

/* ---------- the channel's own invoice ---------- */

function Invoices({ views }: { views: ReactNode }) {
  const { search, page, size, set } = useFeesSearch();
  const admin = useAdmin();
  const { account } = useAccounts();
  const company = useCompanyFilter();
  const [editing, setEditing] = useState<ChannelInvoiceVat | null>(null);
  const accountId = useAccountChoice(search.account);
  const query = { company_id: company, channel_account_id: accountId, page, limit: size };
  const q = useFinance(['channel-invoices', query], () => figuresApi.invoices(query));
  useFirstPageWhenEmpty(page, q.data, () => {
    set({});
  });
  const columns: Array<DataColumn<ChannelInvoiceVat>> = [
    {
      id: 'month',
      header: 'Month',
      width: 160,
      cell: (r) => <span className="text-13 font-medium">{monthLabel(`${r.month}-01`)}</span>,
    },
    {
      id: 'account',
      header: 'Channel account',
      width: 'minmax(200px,1fr)',
      cell: (r) => (
        <>
          <AccountCell id={r.channel_account_id} />
          <Sub>
            <CompanyCell id={r.company_id} />
          </Sub>
        </>
      ),
    },
    {
      id: 'counted',
      header: 'VAT from the fees',
      width: 150,
      align: 'right',
      cell: (r) => <MoneyCell pence={r.counted_vat_pence} />,
    },
    {
      id: 'invoice',
      header: 'VAT on the invoice',
      width: 160,
      align: 'right',
      cell: (r) =>
        r.invoice_vat_pence === null ? (
          <span className="text-13 text-ink-muted">Not entered</span>
        ) : (
          <MoneyCell pence={r.invoice_vat_pence} />
        ),
    },
    {
      id: 'check',
      header: 'Check',
      width: 'minmax(220px,1fr)',
      cell: (r) =>
        r.difference_pence === null ? (
          <EmptyCell label="Nothing to check yet" />
        ) : r.difference_pence === 0 ? (
          <StatusLabel tone="success">Agrees</StatusLabel>
        ) : (
          <>
            <StatusLabel tone="warning">
              {formatPence(Math.abs(r.difference_pence))}{' '}
              {r.difference_pence > 0 ? 'higher' : 'lower'} on the invoice
            </StatusLabel>
            <Sub className="pl-[22px]">Counted in the VAT settlement</Sub>
          </>
        ),
    },
    {
      id: 'actions',
      header: 'Actions',
      width: 130,
      cell: (r) =>
        r.filed ? (
          <StatusLabel tone="neutral" icon={Lock}>
            Filed
          </StatusLabel>
        ) : admin ? (
          <Button
            size="sm"
            aria-label={`${r.invoice_vat_pence === null ? 'Enter' : 'Change'} the invoice VAT of ${account(r.channel_account_id)?.name ?? 'this account'}, ${monthLabel(`${r.month}-01`)}`}
            onClick={() => {
              setEditing(r);
            }}
          >
            {r.invoice_vat_pence === null ? 'Enter' : 'Change'}
          </Button>
        ) : null,
    },
  ];
  return (
    <>
      <ListToolbar
        views={views}
        phoneChips={
          accountId
            ? [
                {
                  key: 'account',
                  label: account(accountId)?.name ?? 'One account',
                  onRemove: () => {
                    set({ account: undefined });
                  },
                },
              ]
            : []
        }
      >
        <AccountFilter
          value={search.account}
          onChange={(id) => {
            set({ account: id });
          }}
        />
        <span className="text-13 text-ink-muted">
          Enter the VAT total of each invoice the channel sends you.
        </span>
      </ListToolbar>
      <DataTable
        label="Channel invoices"
        rows={q.data?.items ?? []}
        rowId={(r) => `${r.channel_account_id}|${r.month}`}
        columns={columns}
        rowOffset={(page - 1) * size}
        totalRows={q.data?.total ?? 0}
        scrollKey={JSON.stringify(query)}
        status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
        empty={
          <EmptyState
            title="Nothing to check yet"
            body="A month appears here with its first fee."
          />
        }
        error={<LoadFailed what="Channel invoices" retry={() => void q.refetch()} />}
      />
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="months"
        onPage={(p) => {
          set({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          set({ size: s === 50 ? undefined : s });
        }}
      />
      {editing && (
        <InvoiceDialog
          row={editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function InvoiceDialog({ row, onClose }: { row: ChannelInvoiceVat; onClose: () => void }) {
  const { account } = useAccounts();
  const [text, setText] = useState(
    row.invoice_vat_pence === null ? '' : signedPounds(row.invoice_vat_pence),
  );
  const saved = useSaved();
  const s = useSubmit<ChannelInvoiceVat>();
  const put = (pence: number | null) =>
    s.submit(
      () => figuresApi.setInvoice(row.channel_account_id, row.month, pence),
      'The amount could not be saved. Try again.',
      () => {
        saved(pence === null ? 'Invoice VAT taken away' : 'Invoice VAT saved');
        onClose();
      },
    );
  const save = () => {
    const pence = signedPence(text);
    if (pence === null)
      s.setErrors({ invoice_vat_pence: 'Enter the amount in pounds, like 120.00 or -4.10' });
    else void put(pence);
  };
  return (
    <Dialog
      open
      size="sm"
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title="VAT on the channel’s invoice"
      description={`${account(row.channel_account_id)?.name ?? 'This account'}, ${monthLabel(`${row.month}-01`)}`}
      footer={
        <>
          {row.invoice_vat_pence !== null && (
            <Button variant="ghost" className="mr-auto" onClick={() => void put(null)}>
              Take away
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={s.busy} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label="VAT on the invoice (£)"
          required
          error={s.errors.invoice_vat_pence}
          hint={`OmniBridge counted ${formatPence(row.counted_vat_pence)} from the fees. Put a minus in front when the channel gave VAT back.`}
        >
          <Input value={text} onChange={setText} placeholder="0.00" className="num" />
        </Field>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}
