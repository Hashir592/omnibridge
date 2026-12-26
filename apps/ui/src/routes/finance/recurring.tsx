/**
 * Recurring expenses (REC-1 to REC-3): templates that enter an expense on each of their dates.
 * An edit changes future entries only, and the form says so.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Pause, Plus } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  financeApi,
  type ApiReply,
  type RecurringExpense,
  type RecurringFrequency,
  type RecurringState,
} from '../../auth/api.ts';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { ConfirmDialog, Sheet } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { EmptyCell, MoneyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatUkDate, todayLondon } from '../../lib/dates.ts';
import type { PageSize } from '../../lib/paging.ts';
import {
  CompanyCell,
  CompanyField,
  FinanceShell,
  Grid,
  InlineError,
  MoneyFields,
  PartyFields,
  ReasonDialog,
  ReferenceFields,
  useCompanies,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useNames,
  useSubmit,
} from './parts.tsx';
import {
  EMPTY_MONEY,
  FREQUENCIES,
  isReasonRequired,
  needsReason,
  recurringBody,
  recurringForm,
  recurringPatch,
  refusalText,
  type RecurringForm,
} from './rules.ts';

export interface RecurringSearch {
  state?: RecurringState | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/finance/recurring');

const VIEWS: Array<{ id: RecurringState | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'paused', label: 'Paused' },
  { id: 'ended', label: 'Ended' },
];

type Step = 'pause' | 'resume' | 'end';

function State({ state }: { state: RecurringState }) {
  if (state === 'active') return <StatusLabel tone="success">Active</StatusLabel>;
  if (state === 'paused')
    return (
      <StatusLabel tone="warning" icon={Pause}>
        Paused
      </StatusLabel>
    );
  return <StatusLabel tone="neutral">Ended</StatusLabel>;
}

function columns(
  combined: boolean,
  busyId: string | null,
  act: (r: RecurringExpense, step: Step | 'edit') => void,
): Array<DataColumn<RecurringExpense>> {
  return [
    {
      id: 'supplier',
      header: 'Supplier',
      width: 'minmax(200px,1fr)',
      cell: (r) => (
        <>
          <span className="truncate text-13 leading-[18px] font-medium">{r.supplier.name}</span>
          <Sub>{r.category.name}</Sub>
        </>
      ),
    },
    ...(combined
      ? [
          {
            id: 'company',
            header: 'Company',
            width: 168,
            cell: (r: RecurringExpense) => <CompanyCell id={r.company_id} />,
          },
        ]
      : []),
    {
      id: 'gross',
      header: 'Gross',
      width: 116,
      align: 'right',
      cell: (r) => <MoneyCell pence={r.gross_pence} strong />,
    },
    {
      id: 'frequency',
      header: 'Repeats',
      width: 152,
      cell: (r) => (
        <>
          <span className="text-13 leading-[18px]">{FREQUENCIES[r.frequency]}</span>
          <Sub className="num">
            {r.end_date
              ? `until ${formatUkDate(r.end_date)}`
              : `from ${formatUkDate(r.start_date)}`}
          </Sub>
        </>
      ),
    },
    {
      id: 'next',
      header: 'Next entry',
      width: 136,
      cell: (r) =>
        r.next_date && r.state === 'active' ? (
          <>
            <span className="num text-13 leading-[18px]">{formatUkDate(r.next_date)}</span>
            <Sub>{r.auto_paid ? 'Entered as paid' : 'Entered as unpaid'}</Sub>
          </>
        ) : (
          <EmptyCell label="No next entry" />
        ),
    },
    { id: 'state', header: 'State', width: 108, cell: (r) => <State state={r.state} /> },
    {
      id: 'actions',
      header: 'Actions',
      width: 232,
      cell: (r) => {
        if (r.state === 'ended') return null;
        const button = (step: Step | 'edit', label: string) => (
          <Button
            size="sm"
            variant={step === 'edit' ? 'secondary' : 'ghost'}
            disabled={busyId === r.id}
            aria-label={`${label} ${r.supplier.name}`}
            onClick={() => {
              act(r, step);
            }}
          >
            {label}
          </Button>
        );
        return (
          <span className="flex gap-1">
            {button('edit', 'Edit')}
            {r.state === 'active' ? button('pause', 'Pause') : button('resume', 'Resume')}
            {button('end', 'End')}
          </span>
        );
      },
    },
  ];
}

export function RecurringPage() {
  const [adding, setAdding] = useState(false);
  return (
    <FinanceShell
      actions={
        <Button
          variant="primary"
          icon={<Plus />}
          onClick={() => {
            setAdding(true);
          }}
        >
          Add recurring expense
        </Button>
      }
    >
      <RecurringList adding={adding} onAdding={setAdding} />
    </FinanceShell>
  );
}

const STEPS: Record<
  Step,
  { call: (id: string) => Promise<ApiReply<RecurringExpense>>; done: string; failed: string }
> = {
  pause: {
    call: financeApi.pauseRecurring,
    done: 'Paused: no entries until you resume it',
    failed: 'It could not be paused',
  },
  resume: {
    call: financeApi.resumeRecurring,
    done: 'Resumed: dates missed while paused are not filled in',
    failed: 'It could not be resumed',
  },
  end: {
    call: financeApi.endRecurring,
    done: 'Ended: the expenses it entered stay',
    failed: 'It could not be ended',
  },
};

function RecurringList({
  adding,
  onAdding,
}: {
  adding: boolean;
  onAdding: (open: boolean) => void;
}) {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/recurring' });
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const companyId = useCompanyFilter();
  const { combined } = useCompanies();
  const [editing, setEditing] = useState<RecurringExpense | null>(null);
  const [ending, setEnding] = useState<RecurringExpense | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<RecurringSearch>) =>
    void navigate({
      search: (prev: RecurringSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const query = useQuery({
    queryKey: ['finance', 'recurring', persona, companyId, search.state, page, size],
    queryFn: () =>
      financeApi.recurring({ company_id: companyId, state: search.state, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, query.data, () => {
    setSearch({});
  });
  const total = query.data?.total ?? 0;
  const changed = () => void qc.invalidateQueries({ queryKey: ['finance'] });

  const run = async (r: RecurringExpense, step: Step) => {
    setBusyId(r.id);
    try {
      const answer = await STEPS[step].call(r.id);
      if (answer.ok) toast({ title: STEPS[step].done, tone: 'success' });
      else
        toast({
          title: STEPS[step].failed,
          description: refusalText(answer, 'Try again.'),
          tone: 'error',
        });
    } catch {
      toast({
        title: STEPS[step].failed,
        description: 'The server did not answer. Try again.',
        tone: 'error',
      });
    } finally {
      setBusyId(null);
      changed();
    }
  };

  return (
    <>
      <ListToolbar
        views={
          <ViewTabs
            label="Recurring views"
            value={search.state ?? 'all'}
            onChange={(v) => {
              setSearch({ state: v === 'all' ? undefined : v });
            }}
            tabs={VIEWS}
          />
        }
      />
      <DataTable
        label="Recurring expenses"
        rows={query.data?.items ?? []}
        rowId={(r) => r.id}
        columns={columns(combined, busyId, (r, step) => {
          if (step === 'edit') setEditing(r);
          else if (step === 'end') setEnding(r);
          else void run(r, step);
        })}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([companyId, search.state, page, size])}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          search.state ? (
            <EmptyState
              title="None in this view"
              body="Pick another view to see more."
              action={{
                label: 'Show all',
                onClick: () => {
                  setSearch({ state: undefined });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No recurring expenses yet"
              body="Add rent, software or a direct debit once. Each one is entered for you on its date."
              action={{
                label: 'Add recurring expense',
                onClick: () => {
                  onAdding(true);
                },
              }}
            />
          )
        }
        error={
          <ErrorState
            title="Recurring expenses could not load"
            body="The server did not answer. Try again."
            action={{ label: 'Try again', onClick: () => void query.refetch() }}
          />
        }
      />
      <Pager
        status={pagerStatus(query)}
        page={page}
        size={size}
        total={total}
        totalCapped={query.data?.totalCapped ?? false}
        noun="recurring expenses"
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />

      {(adding || editing) && (
        <RecurringSheet
          {...(editing ? { recurring: editing } : {})}
          onClose={() => {
            onAdding(false);
            setEditing(null);
          }}
          onSaved={() => {
            toast({
              title: editing ? 'Saved for future entries' : 'Recurring expense added',
              tone: 'success',
            });
            onAdding(false);
            setEditing(null);
            changed();
          }}
        />
      )}
      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(o) => {
          if (!o) setEnding(null);
        }}
        title="End this recurring expense?"
        description={`No more entries are made for ${ending?.supplier.name ?? 'it'}, and it cannot be started again. Expenses already entered stay.`}
        confirmLabel="End recurring expense"
        destructive
        onConfirm={() => {
          if (ending) void run(ending, 'end');
        }}
      />
    </>
  );
}

const empty = (): RecurringForm => ({
  companyId: null,
  supplier: '',
  category: '',
  money: EMPTY_MONEY,
  invoiceNumber: '',
  supplierVat: '',
  notes: '',
  carrierInvoice: false,
  adInvoice: false,
  frequency: 'monthly',
  startDate: todayLondon(),
  endDate: null,
  dueAfter: '',
  autoPaid: false,
});

function RecurringSheet({
  recurring,
  onClose,
  onSaved,
}: {
  recurring?: RecurringExpense;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { companies, purchasingId, name } = useCompanies();
  const [draft, setDraft] = useState(() => (recurring ? recurringForm(recurring) : empty()));
  const [asking, setAsking] = useState(false);
  const s = useSubmit<RecurringExpense>();
  const names = useNames(draft.supplier);
  const f: RecurringForm = { ...draft, companyId: draft.companyId ?? purchasingId };
  const set = (patch: Partial<RecurringForm>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const company = name(f.companyId ?? '') ?? 'another company';

  const save = (reason?: string) => {
    const fallback = 'It could not be saved. Try again.';
    if (recurring) {
      const r = recurringPatch(f, names);
      if (!r.ok) s.setErrors(r.errors);
      else void s.submit(() => financeApi.updateRecurring(recurring.id, r.body), fallback, onSaved);
      return;
    }
    const r = recurringBody(f, names);
    if (!r.ok) {
      s.setErrors(r.errors);
      return;
    }
    if (reason === undefined && needsReason(companies, f.companyId)) {
      s.reset();
      setAsking(true);
      return;
    }
    void s.submit(
      () => financeApi.createRecurring({ ...r.body, ...(reason ? { reason } : {}) }),
      fallback,
      onSaved,
      (reply) => {
        if (isReasonRequired(reply)) setAsking(true);
        else if (reply.status === 400) setAsking(false);
        return false;
      },
    );
  };

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={recurring ? 'Edit recurring expense' : 'Add recurring expense'}
      description={
        recurring
          ? 'Changes apply to future entries only. Expenses already entered stay as they are.'
          : 'An expense is entered for you on each date, starting with the first.'
      }
      footer={
        <>
          <Button onClick={onClose} disabled={s.busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={s.busy}
            onClick={() => {
              save();
            }}
          >
            {recurring ? 'Save for future entries' : 'Add recurring expense'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {recurring ? (
          <p className="text-13 text-ink-muted">
            Booked to {company}, first entry{' '}
            <span className="num">{formatUkDate(recurring.start_date)}</span>. To change either, end
            this one and add another.
          </p>
        ) : (
          <CompanyField
            value={f.companyId}
            onChange={(id) => {
              set({ companyId: id });
            }}
            error={s.errors.company_id}
            {...(needsReason(companies, f.companyId)
              ? { hint: 'Not the purchasing company: you are asked for a reason when you save.' }
              : {})}
          />
        )}
        <PartyFields value={f} onChange={set} names={names} errors={s.errors} />
        <Grid>
          <Field label="Repeats" required error={s.errors.frequency}>
            <Select
              options={Object.entries(FREQUENCIES).map(([value, label]) => ({ value, label }))}
              value={f.frequency}
              onChange={(v) => {
                if (v) set({ frequency: v as RecurringFrequency });
              }}
            />
          </Field>
          <Field
            label="Due after (days)"
            error={s.errors.due_after_days}
            hint="Empty for no due date."
          >
            <Input
              value={f.dueAfter}
              onChange={(v) => {
                set({ dueAfter: v });
              }}
              inputMode="numeric"
              maxLength={3}
              className="num"
            />
          </Field>
          {!recurring && (
            <Field label="First date" required error={s.errors.start_date}>
              <DatePicker
                value={f.startDate}
                onChange={(v) => {
                  set({ startDate: v });
                }}
                className="w-full"
              />
            </Field>
          )}
          <Field label="Last date" error={s.errors.end_date} hint="Empty to keep going.">
            <DatePicker
              value={f.endDate}
              onChange={(v) => {
                set({ endDate: v });
              }}
              className="w-full"
            />
          </Field>
        </Grid>
        <MoneyFields
          value={f.money}
          onChange={(money) => {
            set({ money });
          }}
          errors={s.errors}
        />
        <label className="flex items-start gap-2 text-13">
          <input
            type="checkbox"
            checked={f.autoPaid}
            onChange={(e) => {
              set({ autoPaid: e.target.checked });
            }}
            className="mt-0.5 size-4 accent-brand-600"
          />
          <span>
            Mark as paid automatically
            <span className="block text-xs text-ink-muted">
              For direct debits: each entry is recorded as paid on its date.
            </span>
          </span>
        </label>
        <ReferenceFields value={f} onChange={set} errors={s.errors} />
        {s.refusal && !asking && <InlineError>{s.refusal}</InlineError>}
      </div>
      <ReasonDialog
        open={asking}
        onOpenChange={(o) => {
          if (!s.busy) {
            setAsking(o);
            if (!o) s.reset();
          }
        }}
        title={`Book this to ${company}?`}
        description={`${company} is not your purchasing company. Say why this cost belongs to it.`}
        confirmLabel="Add recurring expense"
        busy={s.busy}
        refusal={s.refusal}
        onConfirm={save}
      />
    </Sheet>
  );
}
