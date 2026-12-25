/**
 * The expense form (EXP-1, EXP-4, EXP-6): a new expense, or edits to one. The company of a saved
 * expense changes only through Move, so editing shows it as text.
 */
import { X } from 'lucide-react';
import { useState } from 'react';
import { financeApi, type Expense } from '../../auth/api.ts';
import { Button, IconButton } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Dialog, Sheet } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { todayLondon } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import { FilePicker, uploadFiles } from './attachments.tsx';
import {
  CompanyField,
  Grid,
  InlineError,
  MoneyFields,
  PartyFields,
  ReasonDialog,
  ReferenceFields,
  useCompanies,
  useNames,
  useSubmit,
} from './parts.tsx';
import {
  EMPTY_MONEY,
  expenseBody,
  expenseForm,
  expensePatch,
  fileProblem,
  formatBytes,
  isReasonRequired,
  needsReason,
  type ExpenseForm,
} from './rules.ts';

const empty = (): ExpenseForm => ({
  companyId: null,
  supplier: '',
  category: '',
  money: EMPTY_MONEY,
  invoiceNumber: '',
  supplierVat: '',
  notes: '',
  carrierInvoice: false,
  adInvoice: false,
  invoiceDate: todayLondon(),
  dueDate: null,
  status: 'unpaid',
  paidDate: null,
});

/** Mount it only while open, so each opening starts from the record. */
export function ExpenseSheet({
  expense,
  onClose,
  onSaved,
}: {
  /** Absent for a new expense. */
  expense?: Expense;
  onClose: () => void;
  /** `fileProblems` is set when the expense was saved but a file was not. */
  onSaved: (e: Expense, fileProblems: string[]) => void;
}) {
  const { companies, purchasingId, name } = useCompanies();
  const [before] = useState(() => (expense ? expenseForm(expense) : empty()));
  const [draft, setDraft] = useState(before);
  const [files, setFiles] = useState<File[]>([]);
  const [fileNote, setFileNote] = useState<string[]>([]);
  const [asking, setAsking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const s = useSubmit<Expense>();
  const names = useNames(draft.supplier);
  // EXP-1: a new expense starts on the purchasing company.
  const f: ExpenseForm = { ...draft, companyId: draft.companyId ?? purchasingId };
  const set = (patch: Partial<ExpenseForm>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const saved = async (e: Expense) => {
    setAsking(false);
    let problems: string[] = [];
    if (files.length > 0) {
      setUploading(true);
      problems = await uploadFiles(e.id, files);
      setUploading(false);
    }
    onSaved(e, problems);
  };

  const create = (reason?: string) => {
    const r = expenseBody(f, names);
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
      () => financeApi.createExpense({ ...r.body, ...(reason ? { reason } : {}) }),
      'The expense could not be saved. Try again.',
      (e) => void saved(e),
      (reply) => {
        // The purchasing company changed meanwhile, so the reason is asked after all.
        if (isReasonRequired(reply)) {
          setAsking(true);
          return false;
        }
        // Field errors belong to the form, not to the reason step over it.
        if (reply.status === 400) setAsking(false);
        return false;
      },
    );
  };

  const update = (e: Expense) => {
    const r = expensePatch(before, f, names);
    if (!r.ok) {
      s.setErrors(r.errors);
      return;
    }
    if (Object.keys(r.body).length === 0) {
      onClose();
      return;
    }
    void s.submit(
      () => financeApi.updateExpense(e.id, r.body),
      'The expense could not be saved. Try again.',
      (next) => void saved(next),
    );
  };

  const pick = (picked: File[]) => {
    const bad = picked.map(fileProblem).filter((p) => p !== null);
    setFileNote(bad);
    setFiles((prev) => [...prev, ...picked.filter((x) => fileProblem(x) === null)]);
  };

  const busy = s.busy || uploading;
  const company = name(f.companyId ?? '') ?? 'another company';

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
      title={expense ? 'Edit expense' : 'Add expense'}
      description={
        expense
          ? `Booked to ${company}. Use Move on the expense to change the company.`
          : 'One supplier invoice or cost. The server works out net and VAT to the penny.'
      }
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={busy}
            onClick={() => {
              if (expense) update(expense);
              else create();
            }}
          >
            {uploading ? 'Uploading files' : 'Save expense'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!expense && (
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
          <Field label="Invoice date" required error={s.errors.invoice_date}>
            <DatePicker
              value={f.invoiceDate}
              onChange={(v) => {
                set({ invoiceDate: v });
              }}
              className="w-full"
            />
          </Field>
          <Field label="Due date" error={s.errors.due_date}>
            <DatePicker
              value={f.dueDate}
              onChange={(v) => {
                set({ dueDate: v });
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
        <PaidFields value={f} onChange={set} error={s.errors.paid_date} />
        <ReferenceFields value={f} onChange={set} errors={s.errors} />

        {!expense && (
          <div role="group" aria-label="Attachments" className="flex flex-col gap-2">
            <span className="text-13 font-medium">Attachments</span>
            {files.length > 0 && (
              <ul className="flex flex-col">
                {files.map((x, i) => (
                  <li key={`${x.name}-${String(i)}`} className="flex items-center gap-2 text-13">
                    <span className="min-w-0 flex-1 truncate">{x.name}</span>
                    <span className="num text-xs text-ink-muted">{formatBytes(x.size)}</span>
                    <IconButton
                      label={`Remove ${x.name}`}
                      icon={<X />}
                      onClick={() => {
                        setFiles((prev) => prev.filter((y) => y !== x));
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
            <FilePicker label="Choose files" onPick={pick} />
            <span className="text-xs text-ink-muted">
              PDF, JPG or PNG, up to 10 MB each. They upload when you save.
            </span>
            {fileNote.map((n) => (
              <InlineError key={n}>{n}</InlineError>
            ))}
          </div>
        )}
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
        confirmLabel="Save expense"
        busy={busy}
        refusal={s.refusal}
        onConfirm={(reason) => {
          create(reason);
        }}
      />
    </Sheet>
  );
}

function PaidFields({
  value: f,
  onChange,
  error,
}: {
  value: ExpenseForm;
  onChange: (patch: Partial<ExpenseForm>) => void;
  error: string | undefined;
}) {
  return (
    <Grid>
      <fieldset>
        <legend className="text-13 font-medium">Payment</legend>
        <div className="mt-1.5 flex gap-4">
          {(['unpaid', 'paid'] as const).map((v) => (
            <label key={v} className="flex h-9 items-center gap-2 text-13">
              <input
                type="radio"
                name="expense-status"
                checked={f.status === v}
                onChange={() => {
                  onChange({
                    status: v,
                    paidDate: v === 'paid' ? (f.paidDate ?? todayLondon()) : null,
                  });
                }}
                className="size-4 accent-brand-600"
              />
              {v === 'paid' ? 'Paid' : 'Unpaid'}
            </label>
          ))}
        </div>
      </fieldset>
      {f.status === 'paid' && (
        <Field label="Paid date" required error={error}>
          <DatePicker
            value={f.paidDate}
            onChange={(v) => {
              onChange({ paidDate: v });
            }}
            className="w-full"
          />
        </Field>
      )}
    </Grid>
  );
}

/** Mark paid, from the list or the expense itself. Mount it only while open. */
export function PaidDialog({
  expense,
  onClose,
  onSaved,
}: {
  expense: Expense;
  onClose: () => void;
  onSaved: (e: Expense) => void;
}) {
  const [date, setDate] = useState<string | null>(todayLondon());
  const s = useSubmit<Expense>();
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      size="sm"
      title="Mark as paid"
      description={`${expense.supplier.name}, ${formatPence(expense.gross_pence)}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            busy={s.busy}
            onClick={() => {
              if (!date) {
                s.setErrors({ paid_date: 'Enter the date it was paid' });
                return;
              }
              void s.submit(
                () => financeApi.markPaid(expense.id, date),
                'The expense could not be marked paid. Try again.',
                onSaved,
              );
            }}
          >
            Mark paid
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Paid date" required error={s.errors.paid_date}>
          <DatePicker value={date} onChange={setDate} />
        </Field>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}

/** EXP-4: move a saved expense to another company, with a typed reason kept in its history. */
export function MoveDialog({
  expense,
  onClose,
  onSaved,
}: {
  expense: Expense;
  onClose: () => void;
  onSaved: (e: Expense) => void;
}) {
  const { name } = useCompanies();
  const [to, setTo] = useState<string | null>(null);
  const s = useSubmit<Expense>();
  const from = name(expense.company_id) ?? 'another company';
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title="Move to another company"
      description={`${expense.supplier.name}, ${formatPence(expense.gross_pence)}, is booked to ${from}.`}
      confirmLabel="Move expense"
      busy={s.busy}
      refusal={s.refusal ?? s.errors.reason ?? null}
      ready={to !== null}
      onConfirm={(reason) => {
        if (to)
          void s.submit(
            () => financeApi.moveExpense(expense.id, to, reason),
            'The expense could not be moved. Try again.',
            onSaved,
          );
      }}
    >
      <CompanyField
        label="Move to"
        value={to}
        onChange={setTo}
        exclude={expense.company_id}
        error={s.errors.company_id}
      />
    </ReasonDialog>
  );
}
