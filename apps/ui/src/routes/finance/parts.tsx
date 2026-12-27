/**
 * Pieces the Finance screens share (T-0322): the section links, the company select, the fields an
 * expense and a recurring entry have in common, and the typed-reason step of EXP-4.
 */
import { useQuery } from '@tanstack/react-query';
import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  companiesApi,
  financeApi,
  type ApiReply,
  type CompanyRecord,
  type ExpenseCategory,
  type Supplier,
} from '../../auth/api.ts';
import {
  PageHeader,
  sectionLinkActiveClass,
  sectionLinkClass,
  SectionLinks,
} from '../../components/Card.tsx';
import { CompanyRequired } from '../../components/CompanyRequired.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { Autocomplete } from '../../kit/Autocomplete.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input, controlClass } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { cn } from '../../lib/cn.ts';
import { formatPence } from '../../lib/format.ts';
import { penceToPounds } from '../catalogue/rules.ts';
import { InlineError } from '../catalogue/parts.tsx';
import {
  REASON_MIN,
  fieldErrors,
  matchName,
  moneyPreview,
  refusalText,
  vatForSupplier,
  type Basis,
  type CostForm,
  type Errors,
  type FilledVat,
  type MoneyForm,
} from './rules.ts';

export { InlineError };

/** The Finance tab's parts, each with its own address: the figures first, then what feeds them. */
const SECTIONS = [
  ['/finance', 'VAT'],
  ['/finance/profit-and-loss', 'P&L'],
  ['/finance/fees', 'Fees'],
  ['/finance/payouts', 'Payouts'],
  ['/finance/transfers', 'Transfers'],
  ['/finance/expenses', 'Expenses'],
  ['/finance/recurring', 'Recurring'],
  ['/finance/suppliers', 'Suppliers'],
  ['/finance/employees', 'Employees'],
  ['/finance/payroll', 'Payroll'],
  ['/finance/reports', 'Reports'],
  ['/finance/settings', 'Settings'],
] as const;

export function FinanceNav() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <SectionLinks label="Finance">
      {SECTIONS.map(([to, label]) => {
        const on = to === '/finance' ? path === to : path.startsWith(to);
        return (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: to === '/finance', includeSearch: false }}
            aria-current={on ? 'page' : undefined}
            className={cn(sectionLinkClass, on && sectionLinkActiveClass)}
          >
            {label}
          </Link>
        );
      })}
    </SectionLinks>
  );
}

/** A Finance page that reads from top to bottom: the same frame, with the page itself scrolling. */
export function FinancePageShell({
  actions,
  children,
}: {
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <TabGate tab="finance">
      <CompanyRequired title="Finance">
        <div className="h-full overflow-y-auto">
          <div className="px-4 pt-2 pb-12 lg:px-6">
            <PageHeader title="Finance" nav={<FinanceNav />} actions={actions} />
            <div className="mt-3 flex max-w-[1360px] flex-col gap-4">{children}</div>
          </div>
        </div>
      </CompanyRequired>
    </TabGate>
  );
}

/** A Finance list page: title, actions, section links, then the list filling the height. */
export function FinanceShell({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  return (
    <TabGate tab="finance">
      <CompanyRequired title="Finance">
        <div className="flex h-full flex-col px-4 py-2 lg:px-6">
          <PageHeader title="Finance" nav={<FinanceNav />} actions={actions} />
          {children}
        </div>
      </CompanyRequired>
    </TabGate>
  );
}

/** Follows the company switcher: undefined is Combined, the user's permitted companies (TEN-5). */
export function useCompanyFilter(): string | undefined {
  const { companyId } = useAppState();
  return companyId === 'all' ? undefined : companyId;
}

/** The user's permitted companies, with which one buys (EXP-4). */
export function useCompanies() {
  const { session, persona, companyId } = useAppState();
  const { data } = useQuery({
    queryKey: ['companies', persona],
    queryFn: companiesApi.list,
    enabled: !!session,
    staleTime: 5 * 60_000,
  });
  const companies: CompanyRecord[] = data ?? [];
  return {
    companies,
    /** True once the list is read, so a form never starts on the wrong company. */
    ready: data !== undefined,
    /** Hide the company column when the switcher already names one. */
    combined: companyId === 'all' && companies.length > 1,
    name: (id: string) => companies.find((c) => c.id === id)?.trading_name,
    purchasingId: companies.find((c) => c.is_purchasing_company)?.id ?? null,
  };
}

export function CompanyCell({ id }: { id: string }) {
  const { companies } = useCompanies();
  const c = companies.find((x) => x.id === id);
  if (!c) return <span className="text-13 text-ink-muted">Another company</span>;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-13">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: c.badge_colour }}
      />
      <span className="truncate" title={c.trading_name}>
        {c.trading_name}
      </span>
    </span>
  );
}

export function CompanyField({
  value,
  onChange,
  error,
  hint,
  exclude,
  label = 'Company',
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  error?: string | undefined;
  hint?: string;
  exclude?: string;
  label?: string;
}) {
  const { companies } = useCompanies();
  return (
    <Field label={label} required error={error} {...(hint ? { hint } : {})}>
      <Select
        options={companies
          .filter((c) => c.id !== exclude)
          .map((c) => ({ value: c.id, label: c.trading_name }))}
        value={value}
        onChange={onChange}
        placeholder="Choose a company"
      />
    </Field>
  );
}

/** Runs a write and sorts its answer into field errors, a refusal line, or success. */
export function useSubmit<T>() {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const submit = async (
    call: () => Promise<ApiReply<T>>,
    fallback: string,
    onOk: (body: T) => void,
    /** Handles a refusal itself (true), for example the typed-reason step. */
    onRefused?: (r: ApiReply<T>) => boolean,
  ) => {
    setBusy(true);
    setRefusal(null);
    try {
      const r = await call();
      if (r.ok) {
        setErrors({});
        onOk(r.body as T);
        return;
      }
      if (onRefused?.(r)) return;
      const fields = fieldErrors(r);
      setErrors(fields);
      if (Object.keys(fields).length === 0) setRefusal(refusalText(r, fallback));
    } catch {
      setRefusal('The server did not answer. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setErrors({});
    setRefusal(null);
  };
  return { busy, errors, setErrors, refusal, submit, reset };
}

/** Text that follows typing after a short pause, for a server search. */
export function useSettled(text: string, ms = 200): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const t = setTimeout(() => {
      setSettled(text);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [text, ms]);
  return settled;
}

export function useCategories(): ExpenseCategory[] {
  const { session, persona } = useAppState();
  const { data } = useQuery({
    queryKey: ['finance', 'categories', persona],
    queryFn: financeApi.categories,
    enabled: !!session,
    staleTime: 60_000,
  });
  return data ?? [];
}

/** Names used before (EXP-2): suppliers starting with what is typed, and every category. */
export function useNames(supplierText: string): {
  suppliers: Supplier[];
  categories: ExpenseCategory[];
} {
  const { session, persona } = useAppState();
  const q = useSettled(supplierText.trim().slice(0, 100));
  const categories = useCategories();
  const suppliers = useQuery({
    queryKey: ['finance', 'suppliers', persona, 'names', q],
    queryFn: () => financeApi.suppliers({ limit: 20, q: q || undefined }),
    enabled: !!session,
    placeholderData: (prev) => prev,
  });
  return { suppliers: suppliers.data?.items ?? [], categories };
}

export function Grid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 items-start gap-3">{children}</div>;
}

export function TextArea({
  label,
  value,
  onChange,
  maxLength,
  hint,
  error,
  rows = 3,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  maxLength: number;
  hint?: string;
  error?: string | undefined;
  rows?: number;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-13 font-medium">
        {label}
      </label>
      <textarea
        id={id}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        maxLength={maxLength}
        rows={rows}
        aria-invalid={error ? true : undefined}
        aria-describedby={hint || error ? `${id}-note` : undefined}
        className={cn(controlClass, 'h-auto resize-y py-2', error && 'border-danger')}
      />
      {(error ?? hint) && (
        <span
          id={`${id}-note`}
          className={cn('text-xs', error ? 'font-medium text-danger' : 'text-ink-muted')}
        >
          {error ?? hint}
        </span>
      )}
    </div>
  );
}

const BASIS: Array<{ value: Basis; label: string }> = [
  { value: 'inclusive', label: 'VAT inclusive' },
  { value: 'exclusive', label: 'VAT exclusive' },
];

/** EXP-1: the amount with its inclusive / exclusive toggle, the rate, and a VAT that can be typed. */
export function MoneyFields({
  value: m,
  onChange,
  errors,
}: {
  value: MoneyForm;
  onChange: (m: MoneyForm) => void;
  errors: Errors;
}) {
  const name = useId();
  const shown = moneyPreview(m);
  const set = (patch: Partial<MoneyForm>) => {
    onChange({ ...m, ...patch });
  };
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1.5 text-13 font-medium">Amount typed as</legend>
      <div className="inline-flex w-fit rounded-ctl border border-border bg-rail p-0.5">
        {BASIS.map((b) => (
          <label
            key={b.value}
            className={cn(
              'flex h-8 items-center rounded-[6px] px-3 text-13 font-medium has-focus-visible:outline-2 has-focus-visible:outline-brand-600',
              m.basis === b.value ? 'bg-side text-white' : 'text-ink-muted hover:text-ink',
            )}
          >
            <input
              type="radio"
              name={name}
              className="sr-only"
              checked={m.basis === b.value}
              onChange={() => {
                set({ basis: b.value });
              }}
            />
            {b.label}
          </label>
        ))}
      </div>
      <Grid>
        <Field
          label={m.basis === 'inclusive' ? 'Total with VAT (£)' : 'Net amount (£)'}
          required
          error={errors['money.amount_pence']}
        >
          <Input
            value={m.amount}
            onChange={(v) => {
              set({ amount: v });
            }}
            inputMode="decimal"
            placeholder="0.00"
            className="num"
          />
        </Field>
        <Field label="VAT rate (%)" required error={errors['money.vat_rate_bp']}>
          <Input
            value={m.rate}
            onChange={(v) => {
              set({ rate: v });
            }}
            inputMode="decimal"
            className="num"
          />
        </Field>
      </Grid>
      <Field
        label="VAT amount (£)"
        error={errors['money.vat_pence']}
        hint={
          m.vat === null
            ? 'Worked out for you. Change it only to match the invoice.'
            : shown
              ? `Typed from the invoice. The calculated VAT is ${formatPence(shown.calculated)}.`
              : 'Typed from the invoice.'
        }
      >
        <div className="flex items-center gap-2">
          <Input
            value={m.vat ?? (shown ? penceToPounds(shown.vat) : '')}
            onChange={(v) => {
              set({ vat: v });
            }}
            inputMode="decimal"
            placeholder="0.00"
            className="num"
          />
          {m.vat !== null && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                set({ vat: null });
              }}
            >
              Use calculated
            </Button>
          )}
        </div>
      </Field>
      <dl
        aria-label="Amounts"
        className="num flex flex-wrap gap-x-6 gap-y-1 border-t border-divider pt-3 text-13"
      >
        {(
          [
            ['Net', shown?.net],
            ['VAT', shown?.vat],
            ['Gross', shown?.gross],
          ] as const
        ).map(([label, pence]) => (
          <div key={label} className="flex gap-1.5">
            <dt className="text-ink-muted">{label}</dt>
            <dd className="font-medium">{pence === undefined ? '-' : formatPence(pence)}</dd>
          </div>
        ))}
      </dl>
    </fieldset>
  );
}

/** Supplier and category: pick one used before or type a new one (EXP-2). */
export function PartyFields({
  value: f,
  onChange,
  names,
  errors,
}: {
  value: CostForm;
  onChange: (patch: Partial<CostForm>) => void;
  names: { suppliers: Supplier[]; categories: ExpenseCategory[] };
  errors: Errors;
}) {
  // What a saved record came with counts as filled, so another supplier does not inherit it.
  const filled = useRef<FilledVat>({ supplier: f.supplier, vat: f.supplierVat });
  const open = names.categories.filter((c) => !c.system);
  const newCategory = f.category.trim() !== '' && !matchName(names.categories, f.category);
  return (
    <>
      <Field
        label="Supplier"
        required
        error={errors.supplier}
        hint="Pick one used before, or type a new name."
      >
        <Autocomplete
          value={f.supplier}
          onChange={(v) => {
            const vat = vatForSupplier(names.suppliers, v, f.supplierVat, filled.current);
            if (vat !== '' && vat !== f.supplierVat) filled.current = { supplier: v, vat };
            onChange({ supplier: v, supplierVat: vat });
          }}
          options={names.suppliers.map((s) => s.name)}
          maxLength={200}
        />
      </Field>
      <Field
        label="Category"
        required
        error={errors.category}
        hint={
          newCategory && names.categories.length > 0
            ? 'New category: it is added when you save.'
            : 'Pick one used before, or type a new name.'
        }
      >
        <Autocomplete
          value={f.category}
          onChange={(v) => {
            onChange({ category: v });
          }}
          options={open.map((c) => c.name)}
          maxLength={200}
        />
      </Field>
    </>
  );
}

/** Invoice number, supplier VAT number, notes and the carrier-invoice mark (ADR-115). */
export function ReferenceFields({
  value: f,
  onChange,
  errors,
}: {
  value: CostForm;
  onChange: (patch: Partial<CostForm>) => void;
  errors: Errors;
}) {
  const { session } = useAppState();
  return (
    <>
      <Grid>
        <Field label="Invoice number" error={errors.invoice_number}>
          <Input
            value={f.invoiceNumber}
            onChange={(v) => {
              onChange({ invoiceNumber: v });
            }}
            maxLength={100}
            className="ref"
          />
        </Field>
        <Field label="Supplier VAT number" error={errors.supplier_vat_number}>
          <Input
            value={f.supplierVat}
            onChange={(v) => {
              onChange({ supplierVat: v });
            }}
            maxLength={20}
            className="ref"
          />
        </Field>
      </Grid>
      <TextArea
        label="Notes"
        value={f.notes}
        onChange={(v) => {
          onChange({ notes: v });
        }}
        maxLength={2_000}
        error={errors.notes}
        hint="Do not write customer details here."
      />
      <label className="flex items-start gap-2 text-13">
        <input
          type="checkbox"
          checked={f.carrierInvoice}
          onChange={(e) => {
            // An expense has one mark at most.
            onChange({
              carrierInvoice: e.target.checked,
              ...(e.target.checked ? { adInvoice: false } : {}),
            });
          }}
          className="mt-0.5 size-4 shrink-0 accent-brand-600"
        />
        <span>
          The carrier’s invoice for labels bought in OmniBridge
          <span className="block text-xs text-ink-muted">
            Its VAT is claimed. Its cost is left out of the P&L, which counts each label already.
          </span>
        </span>
      </label>
      {(session?.modules.advertising || f.adInvoice) && (
        <label className="flex items-start gap-2 text-13">
          <input
            type="checkbox"
            checked={f.adInvoice}
            onChange={(e) => {
              onChange({
                adInvoice: e.target.checked,
                ...(e.target.checked ? { carrierInvoice: false } : {}),
              });
            }}
            className="mt-0.5 size-4 shrink-0 accent-brand-600"
          />
          <span>
            Amazon’s invoice for these adverts
            <span className="block text-xs text-ink-muted">
              Its VAT is claimed. Its cost is left out of the P&L from the first day OmniBridge has
              the advert reports, which count each day’s spend already.
            </span>
          </span>
        </label>
      )}
    </>
  );
}

/**
 * EXP-4: the confirmation step for a company other than the purchasing one. The typed reason is
 * kept in the expense's history, so it needs at least 10 characters.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  busy,
  refusal,
  onConfirm,
  children,
  ready = true,
  kept = 'It is kept in the expense’s history.',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  busy: boolean;
  refusal: string | null;
  onConfirm: (reason: string) => void;
  /** Extra fields above the reason, for example the company to move to. */
  children?: ReactNode;
  ready?: boolean;
  /** Where the reason is kept, as a sentence. */
  kept?: string;
}) {
  const [reason, setReason] = useState('');
  useEffect(() => {
    if (!open) setReason('');
  }, [open]);
  const typed = reason.trim().length;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      footer={
        <>
          <Button
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={typed < REASON_MIN || !ready}
            onClick={() => {
              onConfirm(reason.trim());
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {children}
        <TextArea
          label="Reason"
          value={reason}
          onChange={setReason}
          maxLength={500}
          hint={`At least ${String(REASON_MIN)} characters. ${kept}`}
        />
        {refusal && <InlineError>{refusal}</InlineError>}
      </div>
    </Dialog>
  );
}

/** FIN-2: the totals of every matching row, not just the page on screen. */
export function Totals({
  label,
  items,
}: {
  label: string;
  items: Array<readonly [string, number]>;
}) {
  const id = useId();
  return (
    <div className="num flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1 border-border text-13 lg:border-l lg:pl-4">
      <span id={id} className="text-ink-muted">
        {label}
      </span>
      <dl aria-labelledby={id} className="flex flex-wrap gap-x-4 gap-y-1 text-ink">
        {items.map(([name, pence]) => (
          <div key={name} className="flex gap-1.5">
            <dt className="text-ink-muted">{name}</dt>
            <dd className="font-medium">{formatPence(pence)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A search box's text, written to the URL after a short pause in typing. */
export function useSearchDraft(q: string | undefined, setQ: (q: string | undefined) => void) {
  const [draft, setDraft] = useState(q ?? '');
  const written = useRef(q);
  // The URL changed from elsewhere, for example the section link cleared it: show that.
  useEffect(() => {
    if (q === written.current) return;
    written.current = q;
    setDraft(q ?? '');
  }, [q]);
  useEffect(() => {
    const t = setTimeout(() => {
      const next = draft.trim() || undefined;
      if (next === q) return;
      written.current = next;
      setQ(next);
    }, 200);
    return () => {
      clearTimeout(t);
    };
  }, [draft]);
  return [draft, setDraft] as const;
}

/**
 * Back to page 1 when this page has no rows but the list does: after a company switch, or when the
 * last row of the last page left the view.
 */
export function useFirstPageWhenEmpty(
  page: number,
  data: { items: readonly unknown[]; total: number } | undefined,
  toFirst: () => void,
) {
  const lost = page > 1 && data !== undefined && data.items.length === 0 && data.total > 0;
  useEffect(() => {
    if (lost) toFirst();
  }, [lost]);
}
