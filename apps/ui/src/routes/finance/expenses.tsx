/** The expense list (EXP-1, EXP-5, FIN-2): views, filters in the URL, totals of every match. */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Paperclip, Plus, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { financeApi, type Expense, type ExpenseQuery } from '../../auth/api.ts';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button, buttonClass } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { EmptyCell, MoneyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import {
  FilterChips,
  ListToolbar,
  SearchBox,
  ViewTabs,
  type Chip,
} from '../../kit/table/Toolbar.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import type { PageSize } from '../../lib/paging.ts';
import { ExpenseSheet, PaidDialog } from './expense-form.tsx';
import {
  CompanyCell,
  FinanceShell,
  Totals,
  useCategories,
  useCompanies,
  useCompanyFilter,
  useFirstPageWhenEmpty,
  useSearchDraft,
} from './parts.tsx';

export type ExpenseView = 'all' | 'unpaid' | 'overdue' | 'paid';

export interface ExpensesSearch {
  view?: Exclude<ExpenseView, 'all'> | undefined;
  q?: string | undefined;
  category?: string | undefined;
  supplier?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const VIEWS: Array<{ id: ExpenseView; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unpaid', label: 'Unpaid' },
  { id: 'overdue', label: 'Overdue' },
  { id: 'paid', label: 'Paid' },
];

const route = getRouteApi('/finance/expenses');

export function expenseQuery(s: ExpensesSearch, companyId: string | undefined): ExpenseQuery {
  return {
    company_id: companyId,
    status: s.view === 'paid' || s.view === 'unpaid' ? s.view : undefined,
    overdue: s.view === 'overdue' ? 'true' : undefined,
    supplier_id: s.supplier,
    category_id: s.category,
    from: s.from,
    to: s.to,
    q: s.q,
  };
}

export function ExpenseStatusCell({ expense: e }: { expense: Expense }) {
  if (e.status === 'paid')
    return (
      <>
        <StatusLabel tone="success">Paid</StatusLabel>
        {e.paid_date && <Sub className="num">{formatUkDate(e.paid_date)}</Sub>}
      </>
    );
  return (
    <>
      <StatusLabel tone={e.overdue ? 'danger' : 'neutral'}>
        {e.overdue ? 'Overdue' : 'Unpaid'}
      </StatusLabel>
      {e.due_date && <Sub className="num">Due {formatUkDate(e.due_date)}</Sub>}
    </>
  );
}

function columns(combined: boolean, pay: (e: Expense) => void): Array<DataColumn<Expense>> {
  return [
    {
      id: 'date',
      header: 'Invoice date',
      width: 104,
      cell: (e) => <span className="num text-13">{formatUkDate(e.invoice_date)}</span>,
    },
    {
      id: 'supplier',
      header: 'Supplier',
      width: 'minmax(168px,1fr)',
      cell: (e) => (
        <>
          <Link
            to="/finance/expenses/$expenseId"
            params={{ expenseId: e.id }}
            className="truncate text-13 leading-[18px] font-medium text-ink hover:text-brand-600 hover:underline"
          >
            {e.supplier.name}
          </Link>
          {(e.invoice_number ?? e.recurring_id) && (
            <Sub className={e.invoice_number ? 'ref' : undefined}>
              {e.invoice_number ?? 'Recurring'}
            </Sub>
          )}
        </>
      ),
    },
    ...(combined
      ? [
          {
            id: 'company',
            header: 'Company',
            width: 152,
            cell: (e: Expense) => <CompanyCell id={e.company_id} />,
          },
        ]
      : []),
    {
      id: 'category',
      header: 'Category',
      width: 'minmax(148px,216px)',
      cell: (e) => (
        <span className="truncate text-13" title={e.category.name}>
          {e.category.name}
        </span>
      ),
    },
    {
      id: 'net',
      header: 'Net',
      width: 100,
      align: 'right',
      cell: (e) => <MoneyCell pence={e.net_pence} />,
    },
    {
      id: 'vat',
      header: 'VAT',
      width: 88,
      align: 'right',
      cell: (e) => <MoneyCell pence={e.vat_pence} />,
    },
    {
      id: 'gross',
      header: 'Gross',
      width: 104,
      align: 'right',
      cell: (e) => <MoneyCell pence={e.gross_pence} strong />,
    },
    {
      id: 'status',
      header: 'Status',
      width: 132,
      cell: (e) => <ExpenseStatusCell expense={e} />,
    },
    {
      id: 'files',
      header: 'Files',
      width: 56,
      cell: (e) =>
        e.attachment_count === 0 ? (
          <EmptyCell label="No files" />
        ) : (
          <span className="num inline-flex items-center gap-1 text-13">
            <Paperclip className="size-3.5 text-ink-muted" aria-hidden />
            {e.attachment_count}
          </span>
        ),
    },
    {
      id: 'actions',
      header: 'Action',
      width: 112,
      cell: (e) =>
        e.status === 'unpaid' ? (
          <Button
            size="sm"
            aria-label={`Mark ${e.supplier.name} paid`}
            onClick={() => {
              pay(e);
            }}
          >
            Mark paid
          </Button>
        ) : null,
    },
  ];
}

export function ExpensesPage() {
  const [adding, setAdding] = useState(false);
  return (
    <FinanceShell
      actions={
        <>
          <Link to="/finance/expenses/import" className={buttonClass()}>
            <Upload className="size-4" aria-hidden /> Import invoices
          </Link>
          <Button
            variant="primary"
            icon={<Plus />}
            onClick={() => {
              setAdding(true);
            }}
          >
            Add expense
          </Button>
        </>
      }
    >
      <ExpenseList adding={adding} onAdding={setAdding} />
    </FinanceShell>
  );
}

function ExpenseList({ adding, onAdding }: { adding: boolean; onAdding: (open: boolean) => void }) {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/expenses' });
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const companyId = useCompanyFilter();
  const { combined } = useCompanies();
  const categories = useCategories();
  const [paying, setPaying] = useState<Expense | null>(null);

  const view = search.view ?? 'all';
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<ExpensesSearch>) =>
    void navigate({
      search: (prev: ExpensesSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });

  const [qDraft, setQDraft] = useSearchDraft(search.q, (q) => {
    setSearch({ q });
  });

  const filter = expenseQuery(search, companyId);
  const query = useQuery({
    queryKey: ['finance', 'expenses', persona, filter, page, size],
    queryFn: () => financeApi.expenses({ ...filter, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, query.data, () => {
    setSearch({});
  });
  const cols = useMemo(() => columns(combined, setPaying), [combined]);
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const status = query.isError ? 'error' : query.isPending ? 'loading' : 'ready';
  const changed = () => void qc.invalidateQueries({ queryKey: ['finance'] });

  const clearAll = () => {
    setQDraft('');
    void navigate({ search: { view: search.view, size: search.size }, replace: true });
  };
  const chip = (key: keyof ExpensesSearch, label: string): Chip => ({
    key,
    label,
    onRemove: () => {
      if (key === 'q') setQDraft('');
      else setSearch({ [key]: undefined });
    },
  });
  const chips: Chip[] = [
    ...(search.q ? [chip('q', `Search: ${search.q}`)] : []),
    ...(search.supplier
      ? [chip('supplier', `Supplier: ${rows[0]?.supplier.name ?? 'one supplier'}`)]
      : []),
    ...(search.category
      ? [
          chip(
            'category',
            `Category: ${categories.find((c) => c.id === search.category)?.name ?? 'one category'}`,
          ),
        ]
      : []),
    ...(search.from ? [chip('from', `From ${formatUkDate(search.from)}`)] : []),
    ...(search.to ? [chip('to', `To ${formatUkDate(search.to)}`)] : []),
  ];
  const filtered = chips.length > 0 || view !== 'all';

  return (
    <>
      <ListToolbar
        filterCount={chips.length}
        views={
          <ViewTabs
            label="Expense views"
            value={view}
            onChange={(v) => {
              setSearch({ view: v === 'all' ? undefined : v });
            }}
            tabs={VIEWS}
          />
        }
      >
        <SearchBox
          label="Search by supplier or invoice number"
          placeholder="Supplier or invoice number"
          value={qDraft}
          onChange={setQDraft}
          maxLength={100}
        />
        <div className="w-52 shrink-0">
          <Select
            label="Category"
            options={[
              { value: 'all', label: 'Every category' },
              ...categories.filter((c) => !c.system).map((c) => ({ value: c.id, label: c.name })),
            ]}
            value={search.category ?? 'all'}
            onChange={(v) => {
              setSearch({ category: v && v !== 'all' ? v : undefined });
            }}
          />
        </div>
        <span className="flex items-center gap-2 text-13 max-md:flex-wrap text-ink-muted">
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
      </ListToolbar>
      <FilterChips chips={chips} onClearAll={clearAll} />

      <DataTable
        label="Expenses"
        rows={rows}
        rowId={(e) => e.id}
        columns={cols}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([filter, page, size])}
        status={status}
        empty={
          !chips.length && view !== 'all' ? (
            <EmptyState
              title={`No ${view} expenses`}
              body={
                view === 'overdue'
                  ? 'Unpaid expenses past their due date will appear here.'
                  : 'Expenses with this payment status will appear here.'
              }
            />
          ) : filtered ? (
            <EmptyState
              title="No expenses match"
              body="Clear a filter or pick another view to see more."
              action={{
                label: 'Clear filters',
                onClick: () => {
                  setQDraft('');
                  void navigate({ search: {}, replace: true });
                },
              }}
            />
          ) : (
            <EmptyState
              title="No expenses yet"
              body="Add a supplier invoice, or import many at once."
              action={{
                label: 'Add expense',
                onClick: () => {
                  onAdding(true);
                },
              }}
            />
          )
        }
        error={
          <ErrorState
            title="Expenses could not load"
            body="The server did not answer. Try again in a few minutes."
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
        noun="expenses"
        totals={
          query.data &&
          total > 0 && (
            <Totals
              label={filtered ? 'Totals of every match' : 'Totals of every expense'}
              items={[
                ['Net', query.data.totals.net_pence],
                ['VAT', query.data.totals.vat_pence],
                ['Gross', query.data.totals.gross_pence],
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

      {adding && (
        <ExpenseSheet
          onClose={() => {
            onAdding(false);
          }}
          onSaved={(e, problems) => {
            onAdding(false);
            changed();
            if (problems.length > 0) {
              toast({
                title: 'Expense saved, but not every file',
                description: problems.join(' '),
                tone: 'error',
              });
              void navigate({ to: '/finance/expenses/$expenseId', params: { expenseId: e.id } });
            } else toast({ title: 'Expense saved', tone: 'success' });
          }}
        />
      )}
      {paying && (
        <PaidDialog
          expense={paying}
          onClose={() => {
            setPaying(null);
          }}
          onSaved={() => {
            setPaying(null);
            changed();
            toast({ title: 'Marked as paid', tone: 'success' });
          }}
        />
      )}
    </>
  );
}
