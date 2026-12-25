/**
 * The files for the accountant (XP-1, XP-2): six reports, the files of the expenses register, and
 * the Xero journals of one company with their account codes. All for the same dates.
 */
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Download } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { saveFile, type ApiReply } from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { Button } from '../../kit/Button.tsx';
import { Input, Field } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import {
  figuresApi,
  type DayRange,
  type XeroAccounts,
  type XeroAccountsUpdate,
} from './figures-api.ts';
import {
  codeOf,
  fileName,
  LoadFailed,
  RangePicker,
  useAdmin,
  useFinance,
  useSaved,
} from './figures-parts.tsx';
import {
  rangeDays,
  rangeProblem,
  rangeText,
  REPORTS,
  XERO_LINE,
  type RangeSearch,
} from './figures-rules.ts';
import {
  FinancePageShell,
  InlineError,
  useCompanies,
  useCompanyFilter,
  useSubmit,
} from './parts.tsx';
import { refusalText } from './rules.ts';

const route = getRouteApi('/finance/reports');

export function ReportsPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance/reports' });
  const set = (patch: RangeSearch) =>
    void navigate({ search: (prev: RangeSearch) => ({ ...prev, ...patch }), replace: true });
  const { name, companies } = useCompanies();
  const company = useCompanyFilter() ?? (companies.length === 1 ? companies[0]?.id : undefined);
  const range = rangeDays(search);
  const ok = rangeProblem(range) === null;
  const settings = useFinance(['settings'], figuresApi.settings);
  return (
    <FinancePageShell>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <RangePicker search={search} onChange={set} />
        {company && <VatPeriodPick companyId={company} range={range} onPick={set} />}
      </div>
      <p className="text-13 text-ink-muted">
        For <span className="text-ink">{company ? name(company) : 'your companies combined'}</span>,{' '}
        <span className="num text-ink">{rangeText(range)}</span>. Choose a company at the top of the
        page for its own files{company ? '' : ' and its VAT periods'}.
      </p>
      <Card title="Reports">
        <ul aria-label="Reports" className="px-5 py-1">
          {REPORTS.map((r) => (
            <FileRow
              key={r.id}
              label={r.label}
              text={r.text}
              kind="CSV"
              disabled={!ok}
              name={fileName(r.id, range.from, range.to, 'csv')}
              read={() => figuresApi.report(r.id, { ...range, company_id: company })}
            />
          ))}
          <FileRow
            label="Files of the expenses"
            text="Every invoice and receipt, under the name the expenses register gives it"
            kind="ZIP"
            disabled={!ok}
            name={fileName('expense-files', range.from, range.to, 'zip')}
            read={() => figuresApi.attachments({ ...range, company_id: company })}
            missing="No files in these dates."
          />
        </ul>
      </Card>
      {settings.data?.xero_journals && <Xero range={range} ok={ok} company={company} />}
    </FinancePageShell>
  );
}

/** The company's VAT periods as a short cut to their dates. */
function VatPeriodPick({
  companyId,
  range,
  onPick,
}: {
  companyId: string;
  range: DayRange;
  onPick: (s: RangeSearch) => void;
}) {
  const items =
    useFinance(['vat-periods', companyId], () => figuresApi.vatPeriods(companyId), { fresh: true })
      .data?.items ?? [];
  if (items.length === 0) return null;
  return (
    <div className="w-64">
      <Select
        label="VAT period"
        placeholder="Or a VAT period"
        options={items.map((p) => ({
          value: p.from,
          label: `${formatUkDate(p.from)} to ${formatUkDate(p.to)}`,
        }))}
        value={items.find((p) => p.from === range.from && p.to === range.to)?.from ?? null}
        onChange={(from) => {
          const p = items.find((x) => x.from === from);
          if (p) onPick({ range: 'custom', from: p.from, to: p.to });
        }}
      />
    </div>
  );
}

function FileRow({
  label,
  text,
  kind,
  name,
  read,
  disabled,
  missing,
  onCodes,
}: {
  label: string;
  text: string;
  kind: 'CSV' | 'ZIP';
  name: string;
  read: () => Promise<ApiReply<Blob>>;
  disabled: boolean;
  /** What a 404 means here. */
  missing?: string;
  /** Leads to the account codes when one is missing (XP-2). */
  onCodes?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ReactNode>(null);
  const download = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const r = await read();
      if (r.ok) saveFile(r.body as Blob, name);
      else if (r.status === 404 && missing) setProblem(missing);
      else if (codeOf(r) === 'account_codes_missing' && onCodes) {
        setProblem(refusalText(r, 'Some account codes are missing.'));
        onCodes();
      } else setProblem(refusalText(r, 'The file could not be made. Try again.'));
    } catch {
      setProblem('The server did not answer. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-divider py-3 text-13 last:border-0">
      <span className="min-w-0">
        <span className="font-medium">{label}</span>
        <span className="block text-xs text-ink-muted">{text}</span>
        {problem && (
          <span className="mt-1.5 block">
            <InlineError>{problem}</InlineError>
          </span>
        )}
      </span>
      <Button
        size="sm"
        icon={<Download />}
        busy={busy}
        disabled={disabled}
        aria-label={`Download ${label}, ${kind}`}
        onClick={() => void download()}
      >
        {kind}
      </Button>
    </li>
  );
}

/* ---------- Xero (XP-2) ---------- */

function Xero({
  range,
  ok,
  company,
}: {
  range: DayRange;
  ok: boolean;
  company: string | undefined;
}) {
  const { companies } = useCompanies();
  const [picked, setPicked] = useState<string | null>(null);
  const id = company ?? picked ?? companies[0]?.id ?? '';
  const [show, setShow] = useState(false);
  const q = useFinance(['xero', id], () => figuresApi.xeroAccounts(id), {
    enabled: id !== '',
    fresh: true,
  });
  const missing = q.data
    ? [...q.data.lines, ...q.data.categories].filter((c) => c.code === null).length
    : 0;
  return (
    <Card
      title="Xero"
      aside={
        company === undefined &&
        companies.length > 1 && (
          <div className="w-56">
            <Select
              label="Company for Xero"
              options={companies.map((c) => ({ value: c.id, label: c.trading_name }))}
              value={id}
              onChange={setPicked}
            />
          </div>
        )
      }
    >
      <ul aria-label="Xero" className="border-b border-divider px-5 py-1">
        <FileRow
          key={id}
          label="Manual journals"
          text="One company at a time. Debits and credits are equal in every journal."
          kind="CSV"
          disabled={!ok || id === ''}
          name={fileName('xero-journals', range.from, range.to, 'csv')}
          read={() => figuresApi.xeroJournals(id, range)}
          onCodes={() => {
            setShow(true);
          }}
        />
      </ul>
      <div className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-13">
          <span className="font-medium">Account codes</span>
          {q.data &&
            (missing > 0 ? (
              <StatusLabel tone="warning">{missing} without a code</StatusLabel>
            ) : (
              <StatusLabel tone="success">All set</StatusLabel>
            ))}
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={show}
            onClick={() => {
              setShow(!show);
            }}
          >
            {show ? 'Hide' : 'Show'}
          </Button>
        </div>
        {show &&
          (q.isError ? (
            <LoadFailed what="The account codes" retry={() => void q.refetch()} />
          ) : q.data ? (
            <Codes key={id} accounts={q.data} />
          ) : (
            <LoadingRows rows={4} />
          ))}
      </div>
    </Card>
  );
}

/** As the server takes them: "200", "200-1" or "4000.1". */
const CODE = /^[A-Za-z0-9.-]{1,10}$/;

function Codes({ accounts: a }: { accounts: XeroAccounts }) {
  const admin = useAdmin();
  const saved = useSaved();
  const s = useSubmit<XeroAccounts>();
  const rows = [
    ...a.lines.map((l) => ({ key: l.line, label: XERO_LINE[l.line], code: l.code })),
    ...a.categories.map((c) => ({
      key: c.category_id,
      label: `Expenses: ${c.name}`,
      code: c.code,
    })),
  ];
  const [typed, setTyped] = useState<Record<string, string>>({});
  // A code that was saved comes back from the server; the rest stays as it was typed.
  useEffect(() => {
    const now = new Map<string, string | null>([
      ...a.lines.map((l) => [l.line, l.code] as const),
      ...a.categories.map((c) => [c.category_id, c.code] as const),
    ]);
    setTyped((t) =>
      Object.fromEntries(Object.entries(t).filter(([k, v]) => v.trim() !== (now.get(k) ?? ''))),
    );
  }, [a]);
  const next = (r: (typeof rows)[number]) => (typed[r.key] ?? r.code ?? '').trim();
  const changed = rows.filter((r) => next(r) !== (r.code ?? ''));
  const save = () => {
    const bad = changed.filter((r) => next(r) !== '' && !CODE.test(next(r)));
    if (bad.length > 0) {
      s.setErrors(
        Object.fromEntries(bad.map((r) => [r.key, 'Up to 10 letters, digits, dots or hyphens'])),
      );
      return;
    }
    const code = (r: (typeof rows)[number]) => next(r) || null;
    const body: XeroAccountsUpdate = {
      lines: a.lines.flatMap((l) => {
        const r = changed.find((x) => x.key === l.line);
        return r ? [{ line: l.line, code: code(r) }] : [];
      }),
      categories: a.categories.flatMap((c) => {
        const r = changed.find((x) => x.key === c.category_id);
        return r ? [{ category_id: c.category_id, code: code(r) }] : [];
      }),
    };
    void s.submit(
      () => figuresApi.setXeroAccounts(a.company_id, body),
      'The codes could not be saved. Try again.',
      () => {
        saved('Account codes saved');
      },
    );
  };
  return (
    <div className="mt-4 flex flex-col gap-4">
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map((r) => (
          <Field key={r.key} label={r.label} error={s.errors[r.key]}>
            <Input
              value={typed[r.key] ?? r.code ?? ''}
              onChange={(v) => {
                setTyped((t) => ({ ...t, [r.key]: v }));
              }}
              maxLength={10}
              disabled={!admin}
              placeholder="No code"
              className="ref"
            />
          </Field>
        ))}
      </div>
      {s.refusal && <InlineError>{s.refusal}</InlineError>}
      {admin ? (
        <div>
          <Button variant="primary" busy={s.busy} disabled={changed.length === 0} onClick={save}>
            Save codes
          </Button>
        </div>
      ) : (
        <p className="text-13 text-ink-muted">An admin sets these codes.</p>
      )}
    </div>
  );
}
