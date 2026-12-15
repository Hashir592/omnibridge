/**
 * Supplier invoice import (IMP-1 to IMP-4): upload or paste a table, check every row in a preview,
 * drop what should not go in, then save all of it at once. The checks are the server's; nothing is
 * saved before "Save". The column names, the prompt and the rule come from the contract.
 */
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  IMPORT_COLUMNS,
  IMPORT_MAX_ROWS,
  IMPORT_PII_RULE,
  IMPORT_PROMPT,
} from '@omnibridge/contract/client';
import { Check, ChevronLeft, Copy, Download, FileUp, TriangleAlert, Undo2, X } from 'lucide-react';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  financeApi,
  saveFile,
  type ExpenseImportInput,
  type ExpenseImportPreview,
  type ExpenseImportResult,
  type ExpenseImportRow,
} from '../../auth/api.ts';
import { Card, PageHeader } from '../../components/Card.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { controlClass } from '../../kit/Field.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { EmptyCell, MoneyCell, Sub } from '../../kit/table/cells.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt } from '../../lib/format.ts';
import { formatRate } from '../catalogue/rules.ts';
import { FinanceNav, InlineError, ReasonDialog } from './parts.tsx';
import { importFormat, importIssueText, isReasonRequired, refusalText } from './rules.ts';

/** The contract's cap on the text of one import. */
const MAX_TEXT = 1_000_000;

type Issue = ExpenseImportRow['errors'][number];

/** Which grid column shows a template column's problem; the rest show in the row's summary. */
const GRID_COLUMN: Record<string, string> = {
  company: 'company',
  supplier: 'supplier',
  supplier_vat_number: 'supplier',
  invoice_number: 'invoice',
  invoice_date: 'date',
  due_date: 'due',
  category: 'category',
  description: 'category',
  amount: 'net',
  amount_includes_vat: 'net',
  vat_rate: 'vat',
  vat_amount: 'vat',
  status: 'status',
  paid_date: 'status',
};

/** Named when the grid column holds more than one template column, so nobody fixes the wrong one. */
const PART: Record<string, string> = {
  supplier_vat_number: 'VAT number',
  amount_includes_vat: 'Includes VAT',
  vat_rate: 'Rate',
  paid_date: 'Paid date',
  description: 'Description',
};

export function issueText(i: Issue): string {
  const part = i.column ? PART[i.column] : undefined;
  return part ? `${part}: ${importIssueText(i.code)}` : importIssueText(i.code);
}

const issuesIn = (issues: readonly Issue[], gridColumn: string) =>
  issues.filter((i) => i.column !== null && GRID_COLUMN[i.column] === gridColumn);
const otherIssues = (issues: readonly Issue[]) =>
  issues.filter((i) => i.column === null || !(i.column in GRID_COLUMN));

/** A value with its own problem under it, so each error sits where it has to be fixed. */
function ValueCell({
  row,
  column,
  sub,
  children,
}: {
  row: ExpenseImportRow;
  column: string;
  sub?: ReactNode;
  children: ReactNode;
}) {
  const errors = row.kept ? issuesIn(row.errors, column) : [];
  const text = errors.map(issueText).join('. ');
  return (
    <>
      <span className={cn('truncate text-13 leading-[18px]', !row.kept && 'text-ink-muted')}>
        {children}
      </span>
      {errors.length > 0 ? (
        <span title={text} className="truncate text-xs leading-4 font-medium text-danger">
          {text}
        </span>
      ) : (
        sub && <Sub>{sub}</Sub>
      )}
    </>
  );
}

function Summary({ row }: { row: ExpenseImportRow }) {
  if (!row.kept) return <StatusLabel tone="neutral">Removed</StatusLabel>;
  const issues = row.errors.length > 0 ? row.errors : row.warnings;
  const rest = otherIssues(issues).map(issueText).join('. ');
  if (row.errors.length > 0)
    return (
      <>
        <StatusLabel tone="danger">
          {row.errors.length === 1 ? '1 error' : `${String(row.errors.length)} errors`}
        </StatusLabel>
        {rest && <Sub className="font-medium text-danger">{rest}</Sub>}
      </>
    );
  if (row.warnings.length > 0)
    return (
      <>
        <StatusLabel tone="warning">{rest || issueText(row.warnings[0] as Issue)}</StatusLabel>
        <Sub>Same date and amount</Sub>
      </>
    );
  return <StatusLabel tone="success">Ready</StatusLabel>;
}

const day = (iso: string | null) =>
  iso ? <span className="num">{formatUkDate(iso)}</span> : <EmptyCell label="Empty" />;

function columns(toggle: (line: number) => void, busy: boolean) {
  const cols: Array<DataColumn<ExpenseImportRow>> = [
    {
      id: 'line',
      header: 'Line',
      width: 56,
      cell: (r) => <span className="num text-13 text-ink-muted">{r.line}</span>,
    },
    { id: 'check', header: 'Check', width: 172, cell: (r) => <Summary row={r} /> },
    {
      id: 'actions',
      header: 'Action',
      width: 116,
      cell: (r) => (
        <Button
          size="sm"
          variant="ghost"
          icon={r.kept ? <X /> : <Undo2 />}
          disabled={busy}
          aria-label={`${r.kept ? 'Remove' : 'Put back'} line ${String(r.line)}`}
          onClick={() => {
            toggle(r.line);
          }}
        >
          {r.kept ? 'Remove' : 'Put back'}
        </Button>
      ),
    },
    {
      id: 'company',
      header: 'Company',
      width: 188,
      cell: (r) => (
        <ValueCell row={r} column="company">
          {r.company || <EmptyCell label="Empty" />}
        </ValueCell>
      ),
    },
    {
      id: 'supplier',
      header: 'Supplier',
      width: 200,
      cell: (r) => (
        <ValueCell row={r} column="supplier" sub={r.supplier_vat_number}>
          {r.supplier || <EmptyCell label="Empty" />}
        </ValueCell>
      ),
    },
    {
      id: 'invoice',
      header: 'Invoice number',
      width: 148,
      cell: (r) => (
        <ValueCell row={r} column="invoice">
          {r.invoice_number ? (
            <span className="ref">{r.invoice_number}</span>
          ) : (
            <EmptyCell label="Empty" />
          )}
        </ValueCell>
      ),
    },
    {
      id: 'date',
      header: 'Invoice date',
      width: 112,
      cell: (r) => (
        <ValueCell row={r} column="date">
          {day(r.invoice_date)}
        </ValueCell>
      ),
    },
    {
      id: 'due',
      header: 'Due date',
      width: 112,
      cell: (r) => (
        <ValueCell row={r} column="due">
          {day(r.due_date)}
        </ValueCell>
      ),
    },
    {
      id: 'category',
      header: 'Category',
      width: 188,
      cell: (r) => (
        <ValueCell row={r} column="category" sub={r.description}>
          {r.category || <EmptyCell label="Empty" />}
        </ValueCell>
      ),
    },
    {
      id: 'net',
      header: 'Net',
      width: 132,
      align: 'right',
      cell: (r) => (
        <ValueCell row={r} column="net">
          {money(r.net_pence)}
        </ValueCell>
      ),
    },
    {
      id: 'vat',
      header: 'VAT',
      width: 148,
      align: 'right',
      cell: (r) => (
        <ValueCell
          row={r}
          column="vat"
          sub={r.vat_rate_bp === null ? undefined : `at ${formatRate(r.vat_rate_bp)}`}
        >
          {money(r.vat_pence)}
        </ValueCell>
      ),
    },
    {
      id: 'gross',
      header: 'Gross',
      width: 112,
      align: 'right',
      cell: (r) => money(r.gross_pence),
    },
    {
      id: 'status',
      header: 'Status',
      width: 168,
      cell: (r) => (
        <ValueCell
          row={r}
          column="status"
          sub={r.paid_date ? `on ${formatUkDate(r.paid_date)}` : undefined}
        >
          {r.status === null ? (
            <EmptyCell label="Empty" />
          ) : r.status === 'paid' ? (
            'Paid'
          ) : (
            'Unpaid'
          )}
        </ValueCell>
      ),
    },
  ];
  return cols;
}

const money = (pence: number | null) =>
  pence === null ? <EmptyCell label="Not readable" /> : <MoneyCell pence={pence} />;

/** A CSV saved by Excel is often not UTF-8; reading it as if it were would mangle £ and accents. */
async function readText(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export function ExpenseImportPage() {
  return (
    <TabGate tab="finance">
      <div className="h-full overflow-y-auto">
        <div className="px-4 pt-2 pb-12 lg:px-6">
          <PageHeader title="Finance" />
          <FinanceNav />
          <Link
            to="/finance/expenses"
            className="mt-3 -ml-1 inline-flex h-8 items-center gap-1 rounded-ctl px-1 text-13 text-ink-muted hover:text-ink"
          >
            <ChevronLeft className="size-4" aria-hidden /> Back to expenses
          </Link>
          <h2 className="mt-1 text-lg leading-6 font-semibold tracking-[-0.01em]">
            Import supplier invoices
          </h2>
          <Importer />
        </div>
      </div>
    </TabGate>
  );
}

interface Checked {
  input: ExpenseImportInput;
  preview: ExpenseImportPreview;
}

function Importer() {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const textId = useId();
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [asking, setAsking] = useState(false);
  // Only the newest question counts: a slow older answer must not replace it.
  const ticket = useRef(0);

  const change = (next: string, name: string | null) => {
    ticket.current += 1;
    setText(next);
    setFileName(name);
    setChecked(null);
    setBusy(null);
    setOnlyProblems(false);
    setProblem(
      next.length > MAX_TEXT
        ? 'This is too much for one import. Split it into smaller ones.'
        : null,
    );
  };

  const check = async (drop: readonly number[]): Promise<void> => {
    const mine = ++ticket.current;
    const input: ExpenseImportInput = {
      text,
      format: importFormat(text),
      drop_lines: [...drop].sort((a, b) => a - b),
    };
    setBusy('check');
    setProblem(null);
    try {
      const r = await financeApi.previewImport(input);
      if (mine !== ticket.current) return;
      if (r.ok) setChecked({ input, preview: r.body as ExpenseImportPreview });
      else setProblem(refusalText(r, 'The table could not be checked. Try again.'));
    } catch {
      if (mine === ticket.current) setProblem('The server did not answer. Try again.');
    } finally {
      if (mine === ticket.current) setBusy(null);
    }
  };

  const dropped = checked?.input.drop_lines ?? [];
  const toggle = (line: number) => {
    void check(dropped.includes(line) ? dropped.filter((l) => l !== line) : [...dropped, line]);
  };

  const save = async (reason?: string) => {
    if (!checked) return;
    if (reason === undefined && checked.preview.needs_reason) {
      setAsking(true);
      return;
    }
    const mine = ++ticket.current;
    setBusy('save');
    setProblem(null);
    try {
      const r = await financeApi.commitImport({
        ...checked.input,
        ...(reason ? { reason } : {}),
      });
      if (r.ok) {
        const { created } = r.body as ExpenseImportResult;
        void qc.invalidateQueries({ queryKey: ['finance'] });
        toast({
          title: created === 1 ? '1 expense saved' : `${formatInt(created)} expenses saved`,
          description: 'Add each invoice file on its expense.',
          tone: 'success',
        });
        void navigate({ to: '/finance/expenses' });
        return;
      }
      if (mine !== ticket.current) return;
      if (isReasonRequired(r)) {
        // The purchasing company changed since the preview, so the reason is asked after all.
        setAsking(true);
        return;
      }
      setAsking(false);
      if (r.status === 422) {
        // Something changed since the preview, for example the same invoice was typed in meanwhile.
        await check(checked.input.drop_lines);
        setProblem('Nothing was saved: some rows now have errors. They are marked in the table.');
      } else setProblem(refusalText(r, 'The import could not be saved. Try again.'));
    } catch {
      setAsking(false);
      setProblem(
        'The server did not answer, so it is not certain the import was saved. Check the expense list before trying again.',
      );
    } finally {
      setBusy((b) => (b === 'save' ? null : b));
    }
  };

  return (
    <>
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,460px)]">
        <Card title="Invoices">
          <div className="flex flex-col gap-3 px-5 py-4">
            <div className="flex flex-wrap items-center gap-3">
              <CsvPicker
                label={fileName ? 'Choose another file' : 'Upload a CSV'}
                disabled={busy === 'save'}
                onPick={(f) =>
                  void readText(f).then(
                    (t) => {
                      change(t, f.name);
                    },
                    () => {
                      setProblem(`${f.name} could not be read.`);
                    },
                  )
                }
              />
              <TemplateButton onProblem={setProblem} />
              {fileName && <span className="ref truncate text-13 text-ink-muted">{fileName}</span>}
            </div>
            <label htmlFor={textId} className="text-13 font-medium">
              Or paste a table
            </label>
            <textarea
              id={textId}
              value={text}
              onChange={(e) => {
                change(e.target.value, null);
              }}
              rows={10}
              spellCheck={false}
              disabled={busy === 'save'}
              aria-describedby={`${textId}-hint`}
              className={cn(controlClass, 'ref h-auto resize-y py-2 text-xs leading-5')}
            />
            <p id={`${textId}-hint`} className="text-xs text-ink-muted">
              CSV text, or cells copied from a spreadsheet. The first row holds the column names. Up
              to {formatInt(IMPORT_MAX_ROWS)} rows.
            </p>
            {problem && <InlineError>{problem}</InlineError>}
            <div>
              <Button
                variant={checked ? 'secondary' : 'primary'}
                busy={busy === 'check'}
                disabled={text.trim() === '' || text.length > MAX_TEXT || busy === 'save'}
                onClick={() => void check(dropped)}
              >
                {checked ? 'Check again' : 'Preview'}
              </Button>
            </div>
          </div>
        </Card>
        <PromptCard />
      </div>

      {checked && (
        <Preview
          preview={checked.preview}
          busy={busy}
          onlyProblems={onlyProblems}
          onOnlyProblems={setOnlyProblems}
          onToggle={toggle}
          onDropErrors={() => {
            const bad = checked.preview.rows.filter((r) => r.kept && r.errors.length > 0);
            void check([...dropped, ...bad.map((r) => r.line)]);
          }}
          onSave={() => void save()}
        />
      )}
      <ReasonDialog
        open={asking}
        onOpenChange={(o) => {
          if (busy !== 'save') setAsking(o);
        }}
        title="Book to another company?"
        description="Some rows are for a company that is not your purchasing company. Say why these costs belong to it."
        confirmLabel="Save expenses"
        busy={busy === 'save'}
        refusal={null}
        onConfirm={(reason) => void save(reason)}
      />
    </>
  );
}

function Preview({
  preview: p,
  busy,
  onlyProblems,
  onOnlyProblems,
  onToggle,
  onDropErrors,
  onSave,
}: {
  preview: ExpenseImportPreview;
  busy: 'check' | 'save' | null;
  onlyProblems: boolean;
  onOnlyProblems: (on: boolean) => void;
  onToggle: (line: number) => void;
  onDropErrors: () => void;
  onSave: () => void;
}) {
  const cols = useMemo(() => columns(onToggle, busy !== null), [onToggle, busy]);
  const rows = onlyProblems
    ? p.rows.filter((r) => r.kept && (r.errors.length > 0 || r.warnings.length > 0))
    : p.rows;

  if (p.header_errors.length > 0)
    return (
      <section aria-label="Preview" className="mt-5 flex flex-col gap-2">
        <h3 className="text-sm font-semibold">The table cannot be read yet</h3>
        {p.header_errors.map((e, i) => (
          <InlineError key={`${e.code}-${String(i)}`}>
            {e.column && <span className="ref">{e.column}: </span>}
            {importIssueText(e.code)}
          </InlineError>
        ))}
      </section>
    );

  return (
    <section aria-label="Preview" className="mt-5">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pb-3">
        <h3 className="text-sm font-semibold">Preview</h3>
        <p role="status" className="num text-13 text-ink-muted">
          {formatInt(p.kept_rows)} of {formatInt(p.rows.length)} rows to save
          {p.error_rows > 0 && (
            <span className="font-medium text-danger">, {formatInt(p.error_rows)} with errors</span>
          )}
        </p>
        <label className="flex items-center gap-2 text-13">
          <input
            type="checkbox"
            checked={onlyProblems}
            onChange={(e) => {
              onOnlyProblems(e.target.checked);
            }}
            className="size-4 accent-brand-600"
          />
          Show only rows with problems
        </label>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {p.error_rows > 0 && (
            <Button disabled={busy !== null} onClick={onDropErrors}>
              Remove rows with errors
            </Button>
          )}
          <Button
            variant="primary"
            busy={busy === 'save'}
            disabled={!p.can_commit || busy !== null}
            onClick={onSave}
          >
            {p.kept_rows === 1 ? 'Save 1 expense' : `Save ${formatInt(p.kept_rows)} expenses`}
          </Button>
        </div>
      </div>
      {!p.can_commit && (
        <p className="pb-3 text-13 text-ink-muted">
          {p.kept_rows === 0
            ? 'Every row is removed. Put one back to save.'
            : 'Fix the rows with errors in the table above and check again, or remove them.'}
        </p>
      )}
      <div
        className="flex flex-col"
        style={{ height: `${String(Math.min(560, 58 + Math.max(rows.length, 3) * 56))}px` }}
      >
        <DataTable
          label="Import preview"
          rows={rows}
          rowId={(r) => String(r.line)}
          columns={cols}
          pinned={3}
          status="ready"
          empty={
            <EmptyState title="No rows with problems" body="Every row you keep can be saved." />
          }
        />
      </div>
    </section>
  );
}

function CsvPicker({
  label,
  onPick,
  disabled,
}: {
  label: string;
  onPick: (f: File) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-ctl border border-border bg-card px-3 text-13 font-medium shadow-card hover:bg-hover focus-within:outline-2 focus-within:outline-brand-600 has-disabled:cursor-default has-disabled:opacity-50"
    >
      <FileUp className="size-4" aria-hidden />
      {label}
      <input
        id={id}
        type="file"
        accept=".csv,.tsv,.txt,text/csv"
        disabled={disabled}
        className="sr-only"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onPick(f);
        }}
      />
    </label>
  );
}

function TemplateButton({ onProblem }: { onProblem: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const r = await financeApi.importTemplate();
      if (!r.ok) throw new Error(String(r.status));
      saveFile(r.body as Blob, 'expense-import-template.csv');
    } catch {
      onProblem('The template could not be downloaded. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button icon={<Download />} busy={busy} onClick={() => void download()}>
      Download template
    </Button>
  );
}

/** IMP-4: the ready-to-copy prompt with its rule; both are the contract's own text. */
function PromptCard() {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(IMPORT_PROMPT);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <Card
      title="Prompt for an AI tool"
      aside={
        <Button
          size="sm"
          icon={copied === 'yes' ? <Check /> : <Copy />}
          onClick={() => void copy()}
        >
          {copied === 'yes' ? 'Copied' : 'Copy prompt'}
        </Button>
      }
    >
      <div className="flex flex-col gap-3 px-5 py-4">
        <p className="text-13 text-ink-muted">
          Give your PDF invoices to an AI tool with this prompt, then paste its table here.
        </p>
        <p className="flex items-start gap-2 text-13 font-medium">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <span>{IMPORT_PII_RULE}</span>
        </p>
        <pre
          aria-label="Prompt"
          role="region"
          tabIndex={0}
          className="max-h-64 overflow-auto rounded-ctl border border-border px-3 py-2 text-xs leading-5 break-words whitespace-pre-wrap"
        >
          {IMPORT_PROMPT}
        </pre>
        {copied === 'failed' && (
          <InlineError>It could not be copied. Select the text and copy it.</InlineError>
        )}
        <details className="text-13">
          <summary className="cursor-pointer font-medium">
            The {String(IMPORT_COLUMNS.length)} columns, in order
          </summary>
          <p className="ref mt-2 text-xs leading-5 break-words text-ink-muted">
            {IMPORT_COLUMNS.join(', ')}
          </p>
        </details>
      </div>
    </Card>
  );
}
