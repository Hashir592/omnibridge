/** Payroll (PAY-2, PAY-4): one record per employee per month, with the totals of every match. */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { financeApi, type PayrollRecord } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Combobox } from '../../kit/Combobox.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { ConfirmDialog, Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { EmptyCell, MoneyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { FilterChips, ListToolbar, type Chip } from '../../kit/table/Toolbar.tsx';
import { formatUkDate, todayLondon } from '../../lib/dates.ts';
import type { PageSize } from '../../lib/paging.ts';
import {
  CompanyCell,
  FinanceShell,
  Grid,
  InlineError,
  Totals,
  useCompanies,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useSettled,
  useSubmit,
} from './parts.tsx';
import {
  monthName,
  monthOptions,
  payrollBody,
  payrollForm,
  payrollPatch,
  refusalText,
  type PayrollForm,
} from './rules.ts';

export interface PayrollSearch {
  month?: string | undefined;
  employee?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/finance/payroll');

function columns(
  combined: boolean,
  act: (kind: 'edit' | 'delete', r: PayrollRecord) => void,
): Array<DataColumn<PayrollRecord>> {
  return [
    {
      id: 'month',
      header: 'Month',
      width: 148,
      cell: (r) => (
        <>
          <span className="text-13 leading-[18px]">{monthName(r.month)}</span>
          <Sub className="num">Paid {formatUkDate(r.payment_date)}</Sub>
        </>
      ),
    },
    {
      id: 'employee',
      header: 'Employee',
      width: 'minmax(200px,1fr)',
      cell: (r) => (
        <>
          <span className="truncate text-13 leading-[18px] font-medium">{r.employee.name}</span>
          <Sub className="ref">{r.employee.reference}</Sub>
        </>
      ),
    },
    ...(combined
      ? [
          {
            id: 'company',
            header: 'Company',
            width: 168,
            cell: (r: PayrollRecord) => <CompanyCell id={r.company_id} />,
          },
        ]
      : []),
    {
      id: 'total',
      header: 'Total cost',
      width: 124,
      align: 'right',
      cell: (r) => <MoneyCell pence={r.total_cost_pence} strong />,
    },
    {
      id: 'net',
      header: 'Net paid',
      width: 124,
      align: 'right',
      cell: (r) => <MoneyCell pence={r.net_paid_pence} />,
    },
    {
      id: 'reference',
      header: 'Provider reference',
      width: 168,
      cell: (r) =>
        r.provider_reference ? (
          <span className="ref truncate text-13">{r.provider_reference}</span>
        ) : (
          <EmptyCell label="No reference" />
        ),
    },
    {
      id: 'actions',
      header: 'Actions',
      width: 148,
      cell: (r) => {
        const what = `payroll of ${r.employee.name}, ${monthName(r.month)}`;
        return (
          <span className="flex gap-1">
            <Button
              size="sm"
              aria-label={`Edit ${what}`}
              onClick={() => {
                act('edit', r);
              }}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Delete ${what}`}
              onClick={() => {
                act('delete', r);
              }}
            >
              Delete
            </Button>
          </span>
        );
      },
    },
  ];
}

export function PayrollPage() {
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
          Add payroll record
        </Button>
      }
    >
      <PayrollList adding={adding} onAdding={setAdding} />
    </FinanceShell>
  );
}

function PayrollList({ adding, onAdding }: { adding: boolean; onAdding: (open: boolean) => void }) {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/payroll' });
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const companyId = useCompanyFilter();
  const { combined } = useCompanies();
  const [editing, setEditing] = useState<PayrollRecord | null>(null);
  const [deleting, setDeleting] = useState<PayrollRecord | null>(null);
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<PayrollSearch>) =>
    void navigate({
      search: (prev: PayrollSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const filter = {
    company_id: companyId,
    employee_id: search.employee,
    from_month: search.month,
    to_month: search.month,
  };
  const query = useQuery({
    queryKey: ['finance', 'payroll', persona, filter, page, size],
    queryFn: () => financeApi.payroll({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, query.data, () => {
    setSearch({});
  });
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const changed = () => void qc.invalidateQueries({ queryKey: ['finance'] });
  const close = () => {
    onAdding(false);
    setEditing(null);
  };
  const remove = async (r: PayrollRecord) => {
    const failed = (description: string) => {
      toast({ title: 'The record could not be deleted', description, tone: 'error' });
    };
    try {
      const answer = await financeApi.deletePayroll(r.id);
      if (answer.ok) toast({ title: 'Payroll record deleted', tone: 'success' });
      else failed(refusalText(answer, 'Try again.'));
    } catch {
      failed('The server did not answer. Try again.');
    }
    changed();
  };
  const chips: Chip[] = search.employee
    ? [
        {
          key: 'employee',
          label: `Employee: ${rows[0]?.employee.name ?? 'one employee'}`,
          onRemove: () => {
            setSearch({ employee: undefined });
          },
        },
      ]
    : [];
  const clearAll = () => void navigate({ search: { size: search.size }, replace: true });
  const filtered = chips.length > 0 || !!search.month;
  const months = monthOptions(todayLondon(), search.month);

  return (
    <>
      <ListToolbar
        filterCount={chips.length}
        phoneChips={
          search.month
            ? [
                {
                  key: 'month',
                  label: months.find((m) => m.value === search.month)?.label ?? search.month,
                  onRemove: () => {
                    setSearch({ month: undefined });
                  },
                },
              ]
            : []
        }
      >
        <div className="w-48">
          <Select
            label="Month"
            options={[{ value: 'all', label: 'Every month' }, ...months]}
            value={search.month ?? 'all'}
            onChange={(v) => {
              setSearch({ month: v && v !== 'all' ? v : undefined });
            }}
          />
        </div>
      </ListToolbar>
      <FilterChips chips={chips} onClearAll={clearAll} />
      <DataTable
        label="Payroll"
        rows={rows}
        rowId={(r) => r.id}
        columns={columns(combined, (kind, r) => {
          if (kind === 'edit') setEditing(r);
          else setDeleting(r);
        })}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([filter, page, size])}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          filtered ? (
            <EmptyState
              title="No payroll records match"
              body="Pick another month to see more."
              action={{ label: 'Clear filters', onClick: clearAll }}
            />
          ) : (
            <EmptyState
              title="No payroll records yet"
              body="Add one record per employee per month, from your payroll provider's figures."
              action={{
                label: 'Add payroll record',
                onClick: () => {
                  onAdding(true);
                },
              }}
            />
          )
        }
        error={
          <ErrorState
            title="Payroll could not load"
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
        noun="payroll records"
        totals={
          query.data &&
          total > 0 && (
            <Totals
              label={
                search.month ? `Totals for ${monthName(search.month)}` : 'Totals of every match'
              }
              items={[
                ['Total cost', query.data.totals.total_cost_pence],
                ['Net paid', query.data.totals.net_paid_pence],
              ]}
            />
          )
        }
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />
      {(adding || editing) && (
        <PayrollDialog
          {...(editing ? { record: editing } : {})}
          month={search.month ?? todayLondon().slice(0, 7)}
          onClose={close}
          onSaved={() => {
            close();
            changed();
            toast({ title: 'Payroll record saved', tone: 'success' });
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) setDeleting(null);
        }}
        title="Delete this payroll record?"
        description={
          deleting
            ? `${deleting.employee.name}, ${monthName(deleting.month)}. It is deleted for good.`
            : ''
        }
        confirmLabel="Delete record"
        destructive
        onConfirm={() => {
          if (deleting) void remove(deleting);
        }}
      />
    </>
  );
}

function EmployeePicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const { session, persona } = useAppState();
  const companyId = useCompanyFilter();
  const [typed, setTyped] = useState('');
  const q = useSettled(typed.trim().slice(0, 100));
  const query = useQuery({
    queryKey: ['finance', 'employees', persona, 'pick', companyId, q],
    queryFn: () => financeApi.employees({ company_id: companyId, q: q || undefined, limit: 20 }),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
  const options = useMemo(
    () =>
      (query.data?.items ?? []).map((e) => ({ value: e.id, label: `${e.name} (${e.reference})` })),
    [query.data],
  );
  return (
    <Combobox
      options={options}
      value={value}
      onChange={onChange}
      // A picked name is put in the box as "Name (reference)", which is not a search.
      onInputChange={(t) => {
        if (!options.some((o) => o.label === t)) setTyped(t);
      }}
      placeholder="Name or reference"
      emptyText="No employee with that name"
    />
  );
}

function PayrollDialog({
  record,
  month,
  onClose,
  onSaved,
}: {
  record?: PayrollRecord;
  month: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [f, setF] = useState<PayrollForm>(() =>
    record
      ? payrollForm(record)
      : {
          employeeId: null,
          month,
          paymentDate: todayLondon(),
          totalCost: '',
          netPaid: '',
          providerReference: '',
        },
  );
  const s = useSubmit<PayrollRecord>();
  const set = (patch: Partial<PayrollForm>) => {
    setF((prev) => ({ ...prev, ...patch }));
  };
  const save = () => {
    const r = payrollBody(f);
    if (!r.ok) {
      s.setErrors(r.errors);
      return;
    }
    void s.submit(
      () =>
        record
          ? financeApi.updatePayroll(record.id, payrollPatch(r.body))
          : financeApi.createPayroll(r.body),
      'The record could not be saved. Try again.',
      onSaved,
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={record ? 'Edit payroll record' : 'Add payroll record'}
      description={
        record
          ? `${record.employee.name} (${record.employee.reference})`
          : "One record per employee per month, booked to the employee's company."
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={s.busy} onClick={save}>
            Save record
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!record && (
          <Field
            label="Employee"
            required
            error={s.errors.employee_id}
            hint={
              <>
                Not listed?{' '}
                <Link to="/finance/employees" className="text-brand-600 underline">
                  Add them in Employees
                </Link>{' '}
                first.
              </>
            }
          >
            <EmployeePicker
              value={f.employeeId}
              onChange={(id) => {
                set({ employeeId: id });
              }}
            />
          </Field>
        )}
        <Grid>
          <Field label="Month" required error={s.errors.month}>
            <Select
              options={monthOptions(todayLondon(), f.month)}
              value={f.month}
              onChange={(v) => {
                set({ month: v });
              }}
            />
          </Field>
          <Field label="Payment date" required error={s.errors.payment_date}>
            <DatePicker
              value={f.paymentDate}
              onChange={(v) => {
                set({ paymentDate: v });
              }}
              className="w-full"
            />
          </Field>
          <Field
            label="Total cost (£)"
            required
            error={s.errors.total_cost_pence}
            hint="Gross pay plus employer costs."
          >
            <Input
              value={f.totalCost}
              onChange={(v) => {
                set({ totalCost: v });
              }}
              inputMode="decimal"
              placeholder="0.00"
              className="num"
            />
          </Field>
          <Field
            label="Net paid (£)"
            required
            error={s.errors.net_paid_pence}
            hint="What the employee received."
          >
            <Input
              value={f.netPaid}
              onChange={(v) => {
                set({ netPaid: v });
              }}
              inputMode="decimal"
              placeholder="0.00"
              className="num"
            />
          </Field>
        </Grid>
        <Field label="Provider reference" error={s.errors.provider_reference}>
          <Input
            value={f.providerReference}
            onChange={(v) => {
              set({ providerReference: v });
            }}
            maxLength={100}
            className="ref"
          />
        </Field>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}
