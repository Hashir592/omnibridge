/**
 * Suppliers (EXP-2, EXP-3), shared by every company of the workspace. Bank details are for admins:
 * they are fetched only when an admin asks to see them, held in this dialog's own state and gone
 * when it closes. They are never put in the query cache, a list, a log or a message.
 */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { financeApi, type Supplier, type SupplierBankDetails } from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { EmptyCell } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { ListToolbar, SearchBox } from '../../kit/table/Toolbar.tsx';
import type { PageSize } from '../../lib/paging.ts';
import {
  FinanceShell,
  InlineError,
  useFirstPageWhenEmpty,
  useSearchDraft,
  useSubmit,
} from './parts.tsx';
import { bankBody, refusalText, type BankForm } from './rules.ts';

export interface SuppliersSearch {
  q?: string | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

const route = getRouteApi('/finance/suppliers');

type Open = { kind: 'edit' | 'bank'; supplier: Supplier } | null;

function columns(admin: boolean, open: (o: Open) => void): Array<DataColumn<Supplier>> {
  return [
    {
      id: 'name',
      header: 'Supplier',
      width: 'minmax(220px,1fr)',
      cell: (s) => <span className="truncate text-13 font-medium">{s.name}</span>,
    },
    {
      id: 'vat',
      header: 'VAT number',
      width: 176,
      cell: (s) =>
        s.vat_number ? (
          <span className="ref text-13">{s.vat_number}</span>
        ) : (
          <EmptyCell label="No VAT number" />
        ),
    },
    {
      id: 'bank',
      header: 'Bank details',
      width: 120,
      cell: (s) => (
        <span className={s.has_bank_details ? 'text-13' : 'text-13 text-ink-muted'}>
          {s.has_bank_details ? 'Held' : 'None'}
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      width: admin ? 300 : 180,
      cell: (s) => (
        <span className="flex items-center gap-1">
          <Button
            size="sm"
            aria-label={`Edit ${s.name}`}
            onClick={() => {
              open({ kind: 'edit', supplier: s });
            }}
          >
            Edit
          </Button>
          {admin && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Bank details of ${s.name}`}
              onClick={() => {
                open({ kind: 'bank', supplier: s });
              }}
            >
              Bank details
            </Button>
          )}
          <Link
            to="/finance/expenses"
            search={{ supplier: s.id }}
            aria-label={`Expenses from ${s.name}`}
            className="px-2 text-13 text-brand-600 hover:underline"
          >
            Expenses
          </Link>
        </span>
      ),
    },
  ];
}

export function SuppliersPage() {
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
          Add supplier
        </Button>
      }
    >
      <SupplierList adding={adding} onAdding={setAdding} />
    </FinanceShell>
  );
}

function SupplierList({
  adding,
  onAdding,
}: {
  adding: boolean;
  onAdding: (open: boolean) => void;
}) {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/suppliers' });
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<Open>(null);
  const admin = session?.user.isAdmin ?? false;
  const size: PageSize = search.size ?? 50;
  const page = search.page ?? 1;
  const setSearch = (patch: Partial<SuppliersSearch>) =>
    void navigate({
      search: (prev: SuppliersSearch) => ({ ...prev, page: undefined, ...patch }),
      replace: !('page' in patch),
    });
  const [draft, setDraft] = useSearchDraft(search.q, (q) => {
    setSearch({ q });
  });
  const query = useQuery({
    queryKey: ['finance', 'suppliers', persona, 'list', search.q, page, size],
    queryFn: () => financeApi.suppliers({ q: search.q, page, limit: size }),
    placeholderData: keepPreviousData,
    enabled: !!session,
  });
  useFirstPageWhenEmpty(page, query.data, () => {
    setSearch({});
  });
  const total = query.data?.total ?? 0;
  const close = () => {
    onAdding(false);
    setOpen(null);
  };
  const saved = (title: string) => {
    close();
    void qc.invalidateQueries({ queryKey: ['finance'] });
    toast({ title, tone: 'success' });
  };

  return (
    <>
      <ListToolbar>
        <SearchBox
          label="Search by supplier name"
          placeholder="Supplier name"
          value={draft}
          onChange={setDraft}
          maxLength={100}
        />
      </ListToolbar>
      <DataTable
        label="Suppliers"
        rows={query.data?.items ?? []}
        rowId={(s) => s.id}
        columns={columns(admin, setOpen)}
        rowOffset={(page - 1) * size}
        totalRows={total}
        scrollKey={JSON.stringify([search.q, page, size])}
        status={query.isError ? 'error' : query.isPending ? 'loading' : 'ready'}
        empty={
          search.q ? (
            <EmptyState
              title="No suppliers match"
              body="The search looks at how the name starts."
              action={{
                label: 'Clear search',
                onClick: () => {
                  setDraft('');
                },
              }}
            />
          ) : (
            <EmptyState
              title="No suppliers yet"
              body="A supplier is added the first time you type its name on an expense."
            />
          )
        }
        error={
          <ErrorState
            title="Suppliers could not load"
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
        noun="suppliers"
        onPage={(p) => {
          setSearch({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          setSearch({ size: s === 50 ? undefined : s });
        }}
      />
      {(adding || open?.kind === 'edit') && (
        <SupplierDialog
          {...(open ? { supplier: open.supplier } : {})}
          onClose={close}
          onSaved={() => {
            saved('Supplier saved');
          }}
        />
      )}
      {admin && open?.kind === 'bank' && (
        <BankDialog
          supplier={open.supplier}
          onClose={close}
          onSaved={() => {
            saved('Bank details saved');
          }}
        />
      )}
    </>
  );
}

function SupplierDialog({
  supplier,
  onClose,
  onSaved,
}: {
  supplier?: Supplier;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(supplier?.name ?? '');
  const [vat, setVat] = useState(supplier?.vat_number ?? '');
  const s = useSubmit<Supplier>();
  const save = () => {
    const typed = vat.trim();
    if (!name.trim() || typed.length === 1) {
      s.setErrors({
        ...(name.trim() ? {} : { name: 'Enter the name' }),
        ...(typed.length === 1 ? { vat_number: 'Use 2 to 20 characters' } : {}),
      });
      return;
    }
    const body = { name: name.trim(), vat_number: typed || null };
    void s.submit(
      () =>
        supplier ? financeApi.updateSupplier(supplier.id, body) : financeApi.createSupplier(body),
      'The supplier could not be saved. Try again.',
      onSaved,
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      size="sm"
      title={supplier ? 'Edit supplier' : 'Add supplier'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={s.busy} onClick={save}>
            Save supplier
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name" required error={s.errors.name}>
          <Input value={name} onChange={setName} maxLength={200} />
        </Field>
        <Field label="VAT number" error={s.errors.vat_number}>
          <Input value={vat} onChange={setVat} maxLength={20} className="ref" />
        </Field>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}

const sortCode = (digits: string) => digits.replace(/(\d{2})(?=\d)/g, '$1-');
const NO_BANK: BankForm = { accountName: '', sortCode: '', accountNumber: '', iban: '' };

/** EXP-3: asks first, then shows; saving or clearing is for admins too. */
export function BankDialog({
  supplier,
  onClose,
  onSaved,
}: {
  supplier: Supplier;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [details, setDetails] = useState<SupplierBankDetails | null>(null);
  const [form, setForm] = useState<BankForm | null>(supplier.has_bank_details ? null : NO_BANK);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const s = useSubmit<Supplier>();

  const show = async () => {
    setReading(true);
    setProblem(null);
    try {
      const r = await financeApi.bankDetails(supplier.id);
      if (!r.ok) setProblem(refusalText(r, 'The bank details could not be read. Try again.'));
      else {
        const { bank_details: d } = r.body as { bank_details: SupplierBankDetails | null };
        setDetails(d);
        if (!d) setForm(NO_BANK);
      }
    } catch {
      setProblem('The server did not answer. Try again.');
    } finally {
      setReading(false);
    }
  };
  const put = (next: SupplierBankDetails | null) =>
    s.submit(
      () => financeApi.setBankDetails(supplier.id, next),
      'The bank details could not be saved. Try again.',
      onSaved,
    );
  const save = () => {
    if (!form) return;
    const r = bankBody(form);
    if (r.ok) void put(r.body);
    else s.setErrors(r.errors);
  };
  const set = (patch: Partial<BankForm>) => {
    setForm((prev) => ({ ...(prev ?? NO_BANK), ...patch }));
  };
  const edit = () => {
    if (details)
      setForm({
        accountName: details.account_name,
        sortCode: sortCode(details.sort_code),
        accountNumber: details.account_number,
        iban: details.iban ?? '',
      });
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      size="sm"
      title={`Bank details: ${supplier.name}`}
      description="Only admins can see or change these."
      footer={
        form ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={s.busy} onClick={save}>
              Save bank details
            </Button>
          </>
        ) : details ? (
          <>
            {clearing ? (
              <Button variant="danger" busy={s.busy} onClick={() => void put(null)}>
                Yes, delete them
              </Button>
            ) : (
              <Button
                variant="danger"
                onClick={() => {
                  setClearing(true);
                }}
              >
                Delete
              </Button>
            )}
            <Button onClick={edit}>Change</Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={reading} onClick={() => void show()}>
              Show
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {form ? (
          <>
            <Field label="Name on the account" required error={s.errors.account_name}>
              <Input
                value={form.accountName}
                onChange={(v) => {
                  set({ accountName: v });
                }}
                maxLength={140}
                autoComplete="off"
              />
            </Field>
            <Field label="Sort code" required error={s.errors.sort_code}>
              <Input
                value={form.sortCode}
                onChange={(v) => {
                  set({ sortCode: v });
                }}
                maxLength={10}
                inputMode="numeric"
                autoComplete="off"
                className="num"
              />
            </Field>
            <Field label="Account number" required error={s.errors.account_number}>
              <Input
                value={form.accountNumber}
                onChange={(v) => {
                  set({ accountNumber: v });
                }}
                maxLength={12}
                inputMode="numeric"
                autoComplete="off"
                className="num"
              />
            </Field>
            <Field label="IBAN" error={s.errors.iban}>
              <Input
                value={form.iban}
                onChange={(v) => {
                  set({ iban: v });
                }}
                maxLength={42}
                autoComplete="off"
                className="ref"
              />
            </Field>
          </>
        ) : details ? (
          <dl>
            <DetailRow label="Name on the account">{details.account_name}</DetailRow>
            <DetailRow label="Sort code">
              <span className="num">{sortCode(details.sort_code)}</span>
            </DetailRow>
            <DetailRow label="Account number">
              <span className="num">{details.account_number}</span>
            </DetailRow>
            {details.iban && (
              <DetailRow label="IBAN">
                <span className="ref">{details.iban}</span>
              </DetailRow>
            )}
          </dl>
        ) : (
          <p>Bank details are held for this supplier. Choose Show to read them.</p>
        )}
        {(problem ?? s.refusal) && <InlineError>{problem ?? s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}
