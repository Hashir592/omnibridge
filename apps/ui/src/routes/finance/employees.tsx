/**
 * Employees (PAY-1, USR-10): records for payroll, never a login. PAY-3: there is no field here for
 * a National Insurance number, bank details, home address, date of birth or phone, and the page
 * says so.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { financeApi, type Employee } from '../../auth/api.ts';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Sheet } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, SearchBox, ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatUkDate, todayLondon } from '../../lib/dates.ts';
import type { PageSize } from '../../lib/paging.ts';
import {
  CompanyCell,
  CompanyField,
  FinanceShell,
  Grid,
  InlineError,
  useCompanies,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useSearchDraft,
  useSubmit,
} from './parts.tsx';
import { employeeBody, type EmployeeForm } from './rules.ts';

export interface EmployeesSearch {
  view?: 'inactive' | 'all' | undefined;
  q?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/finance/employees');

/** PAY-3, in plain words, so nobody types it into another field. */
export const NEVER_STORED =
  'Do not enter National Insurance numbers, bank details, home addresses, dates of birth or phone numbers anywhere here. Your payroll provider holds those.';

const WORK_MODE: Record<Employee['work_mode'], string> = { remote: 'Remote', onsite: 'Onsite' };

const VIEWS: Array<{ id: 'active' | 'inactive' | 'all'; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'inactive', label: 'Inactive' },
  { id: 'all', label: 'All' },
];

function columns(combined: boolean, edit: (e: Employee) => void): Array<DataColumn<Employee>> {
  return [
    {
      id: 'name',
      header: 'Name',
      width: 'minmax(200px,1fr)',
      cell: (e) => (
        <>
          <span className="truncate text-13 leading-[18px] font-medium">{e.name}</span>
          <Sub className="ref">{e.reference}</Sub>
        </>
      ),
    },
    ...(combined
      ? [
          {
            id: 'company',
            header: 'Company',
            width: 168,
            cell: (e: Employee) => <CompanyCell id={e.company_id} />,
          },
        ]
      : []),
    {
      id: 'role',
      header: 'Role',
      width: 200,
      cell: (e) => (
        <>
          <span className="truncate text-13 leading-[18px]">{e.role}</span>
          <Sub>{WORK_MODE[e.work_mode]}</Sub>
        </>
      ),
    },
    {
      id: 'dates',
      header: 'Started',
      width: 136,
      cell: (e) => (
        <>
          <span className="num text-13 leading-[18px]">{formatUkDate(e.start_date)}</span>
          {e.end_date && <Sub className="num">until {formatUkDate(e.end_date)}</Sub>}
        </>
      ),
    },
    {
      id: 'active',
      header: 'Status',
      width: 108,
      cell: (e) => (
        <StatusLabel tone={e.active ? 'success' : 'neutral'}>
          {e.active ? 'Active' : 'Inactive'}
        </StatusLabel>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      width: 156,
      cell: (e) => (
        <span className="flex items-center gap-1">
          <Button
            size="sm"
            aria-label={`Edit ${e.name}`}
            onClick={() => {
              edit(e);
            }}
          >
            Edit
          </Button>
          <Link
            to="/finance/payroll"
            search={{ employee: e.id }}
            aria-label={`Payroll of ${e.name}`}
            className="px-2 text-13 text-brand-600 hover:underline"
          >
            Payroll
          </Link>
        </span>
      ),
    },
  ];
}

export function EmployeesPage() {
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
          Add employee
        </Button>
      }
    >
      <EmployeeList adding={adding} onAdding={setAdding} />
    </FinanceShell>
  );
}

function EmployeeList({
  adding,
  onAdding,
}: {
  adding: boolean;
  onAdding: (open: boolean) => void;
}) {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/employees' });
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const companyId = useCompanyFilter();
  const { combined } = useCompanies();
  const [editing, setEditing] = useState<Employee | null>(null);
  const view = search.view ?? 'active';
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<EmployeesSearch>) =>
    void navigate({
      search: (prev: EmployeesSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const [draft, setDraft] = useSearchDraft(search.q, (q) => {
    setSearch({ q });
  });
  const query = useQuery({
    queryKey: ['finance', 'employees', persona, companyId, view, search.q, page, size],
    queryFn: () =>
      financeApi.employees({
        company_id: companyId,
        active: view === 'all' ? undefined : view === 'active' ? 'true' : 'false',
        q: search.q,
        page,
        limit: size,
      }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, query.data, () => {
    setSearch({});
  });
  const total = query.data?.total ?? 0;
  const close = () => {
    onAdding(false);
    setEditing(null);
  };

  return (
    <>
      <ListToolbar
        views={
          <ViewTabs
            label="Employee views"
            value={view}
            onChange={(v) => {
              setSearch({ view: v === 'active' ? undefined : v });
            }}
            tabs={VIEWS}
          />
        }
      >
        <SearchBox
          label="Search by name or reference"
          placeholder="Name or reference"
          value={draft}
          onChange={setDraft}
          maxLength={100}
        />
      </ListToolbar>
      <DataTable
        label="Employees"
        rows={query.data?.items ?? []}
        rowId={(e) => e.id}
        columns={columns(combined, setEditing)}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([companyId, view, search.q, page, size])}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          !search.q && view === 'inactive' ? (
            <EmptyState
              title="No inactive employees"
              body="Employees you mark as inactive will appear here."
            />
          ) : search.q ? (
            <EmptyState
              title="No employees match"
              body="Clear the search or pick another view."
              action={{
                label: 'Show active',
                onClick: () => {
                  setDraft('');
                  void navigate({ search: {}, replace: true });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No employees yet"
              body="Add people to record their monthly payroll cost. An employee is not a user and cannot sign in."
              action={{
                label: 'Add employee',
                onClick: () => {
                  onAdding(true);
                },
              }}
            />
          )
        }
        error={
          <ErrorState
            title="Employees could not load"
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
        noun="employees"
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />
      {(adding || editing) && (
        <EmployeeSheet
          {...(editing ? { employee: editing } : {})}
          onClose={close}
          onSaved={() => {
            close();
            void qc.invalidateQueries({ queryKey: ['finance'] });
            toast({ title: 'Employee saved', tone: 'success' });
          }}
        />
      )}
    </>
  );
}

export function EmployeeSheet({
  employee,
  onClose,
  onSaved,
}: {
  employee?: Employee;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { purchasingId } = useCompanies();
  const [draft, setDraft] = useState<EmployeeForm>(() => ({
    companyId: employee?.company_id ?? null,
    name: employee?.name ?? '',
    reference: employee?.reference ?? '',
    role: employee?.role ?? '',
    workMode: employee?.work_mode ?? 'onsite',
    startDate: employee?.start_date ?? todayLondon(),
    endDate: employee?.end_date ?? null,
    active: employee?.active ?? true,
  }));
  const s = useSubmit<Employee>();
  const f: EmployeeForm = { ...draft, companyId: draft.companyId ?? purchasingId };
  const set = (patch: Partial<EmployeeForm>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const save = () => {
    const r = employeeBody(f);
    if (!r.ok) {
      s.setErrors(r.errors);
      return;
    }
    void s.submit(
      () =>
        employee
          ? financeApi.updateEmployee(employee.id, r.body)
          : financeApi.createEmployee(r.body),
      'The employee could not be saved. Try again.',
      onSaved,
    );
  };
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={employee ? 'Edit employee' : 'Add employee'}
      description={NEVER_STORED}
      footer={
        <>
          <Button onClick={onClose} disabled={s.busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={s.busy} onClick={save}>
            Save employee
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <CompanyField
          value={f.companyId}
          onChange={(id) => {
            set({ companyId: id });
          }}
          error={s.errors.company_id}
        />
        <Field label="Name" required error={s.errors.name}>
          <Input
            value={f.name}
            onChange={(v) => {
              set({ name: v });
            }}
            maxLength={200}
            autoComplete="off"
          />
        </Field>
        <Grid>
          <Field
            label="Reference"
            required
            error={s.errors.reference}
            hint="Your own staff number."
          >
            <Input
              value={f.reference}
              onChange={(v) => {
                set({ reference: v });
              }}
              maxLength={50}
              className="ref"
            />
          </Field>
          <Field label="Role" required error={s.errors.role}>
            <Input
              value={f.role}
              onChange={(v) => {
                set({ role: v });
              }}
              maxLength={100}
            />
          </Field>
          <Field label="Works" required error={s.errors.work_mode}>
            <Select
              options={Object.entries(WORK_MODE).map(([value, label]) => ({ value, label }))}
              value={f.workMode}
              onChange={(v) => {
                if (v) set({ workMode: v as Employee['work_mode'] });
              }}
            />
          </Field>
          <span />
          <Field label="Start date" required error={s.errors.start_date}>
            <DatePicker
              value={f.startDate}
              onChange={(v) => {
                set({ startDate: v });
              }}
              className="w-full"
            />
          </Field>
          <Field label="End date" error={s.errors.end_date}>
            <DatePicker
              value={f.endDate}
              onChange={(v) => {
                set({ endDate: v });
              }}
              className="w-full"
            />
          </Field>
        </Grid>
        <label className="flex items-center gap-2 text-13">
          <input
            type="checkbox"
            checked={f.active}
            onChange={(e) => {
              set({ active: e.target.checked });
            }}
            className="size-4 accent-brand-600"
          />
          Active
        </label>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Sheet>
  );
}
