/** ADS-5: a daily report of the Amazon Ads console, for a company without a connection. */
import { useQueryClient } from '@tanstack/react-query';
import { FileUp } from 'lucide-react';
import { useId, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { ApiProblem } from '../../auth/api.ts';
import { Figure } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt, formatPence } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { counted } from '../sales-profit-rules.ts';
import { adsApi, type AdsCsvReport, type AdsImport } from './api.ts';
import { csvErrorLines } from './rules.ts';

const REPORT: Record<AdsImport['report'], string> = {
  campaigns: 'Campaigns',
  targets: 'Keywords and targets',
  search_terms: 'Search terms',
  products: 'Advertised products',
};
/** The contract's cap on the text of one file. */
const MAX_TEXT = 5_000_000;

function importError(status: number, code: string | undefined): string {
  if (code === 'ads_connected')
    return 'This company has Amazon Ads connected, so its figures come from Amazon. Reports can be uploaded only for a company without a connection.';
  if (status === 403) return 'Only an admin can upload reports.';
  if (status === 413) return 'The file is too large. Upload fewer days at a time.';
  return 'The file could not be checked. Try again in a few minutes.';
}

export function ImportReportDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const id = useId();
  const { session, companyId } = useAppState();
  const companies = session?.companies ?? [];
  const [company, setCompany] = useState<string | null>(
    companyId === 'all' ? (companies[0]?.id ?? null) : companyId,
  );
  const [report, setReport] = useState<AdsImport['report']>('campaigns');
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [seen, setSeen] = useState<AdsCsvReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fresh = () => {
    setSeen(null);
    setError(null);
  };
  const go = async (dry_run: boolean) => {
    if (company === null || file === null) {
      setError('Choose the company and the file first.');
      return;
    }
    setBusy(true);
    setError(null);
    const r = await adsApi
      .importReport({ company_id: company, report, csv: file.csv, dry_run })
      .catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setError(importError(r?.status ?? 0, (r?.body as ApiProblem | undefined)?.code));
      return;
    }
    const d = r.body as AdsCsvReport;
    if (!d.applied) {
      setSeen(d);
      return;
    }
    void qc.invalidateQueries({ queryKey: ['ads'] });
    toast({
      title: 'Report saved',
      description: `${counted(d.valid, 'row', 'rows')} are in the figures now.`,
      tone: 'success',
    });
    onClose();
  };
  const good = seen !== null && seen.errors.length === 0 && seen.valid > 0;
  return (
    <Dialog
      open
      size="lg"
      title="Upload an Amazon Ads report"
      description="For a company that has no Amazon Ads connection. Download a daily report as CSV from the Amazon Ads console. Nothing is saved before you say so."
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {good ? (
            <Button variant="primary" busy={busy} onClick={() => void go(false)}>
              Save {counted(seen.valid, 'row', 'rows')}
            </Button>
          ) : (
            <Button
              variant="primary"
              busy={busy}
              disabled={file === null}
              onClick={() => void go(true)}
            >
              Check the file
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Company">
            <Select
              label="Company"
              options={companies.map((c) => ({ value: c.id, label: c.tradingName }))}
              value={company}
              onChange={(v) => {
                setCompany(v);
                fresh();
              }}
            />
          </Field>
          <Field label="Report" hint="One day per row, not a summary.">
            <Select
              label="Report"
              options={Object.entries(REPORT).map(([value, label]) => ({ value, label }))}
              value={report}
              onChange={(v) => {
                setReport((v ?? 'campaigns') as AdsImport['report']);
                fresh();
              }}
            />
          </Field>
        </div>
        <label
          htmlFor={id}
          className="flex cursor-pointer items-center gap-3 rounded-card border border-dashed border-[#b9bfc8] px-4 py-4 focus-within:border-brand-600 hover:bg-hover"
        >
          <FileUp className="size-5 shrink-0 text-ink-muted" aria-hidden />
          <span className="min-w-0">
            <span className="block truncate font-medium">{file?.name ?? 'Choose a CSV file'}</span>
            <span className="block text-xs text-ink-muted">
              {file
                ? 'Choose another file to replace it'
                : 'As the Ads console gives it, up to 5 MB'}
            </span>
          </span>
          <input
            id={id}
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              // The same file again, after it was corrected, is a new choice too.
              e.target.value = '';
              if (!f) return;
              fresh();
              if (f.size > MAX_TEXT) {
                setFile(null);
                setError('The file is over 5 MB. Upload fewer days at a time.');
                return;
              }
              void f.text().then((csv) => {
                setFile({ name: f.name, csv });
              });
            }}
          />
        </label>
        {error && <InlineError>{error}</InlineError>}
        {seen && <Seen d={seen} />}
      </div>
    </Dialog>
  );
}

function Seen({ d }: { d: AdsCsvReport }) {
  if (d.errors.length > 0)
    return (
      <div>
        <InlineError>
          Nothing can be saved yet: a file goes in whole or not at all.
          {d.errors[0]?.code !== 'other_report' && ' Correct this and choose the file again.'}
        </InlineError>
        <ul className="num mt-2 max-h-48 divide-y divide-divider overflow-y-auto border-y border-divider">
          {csvErrorLines(d.errors).map((text, i) => (
            <li key={`${String(i)}-${text}`} className="py-1.5">
              {text}
            </li>
          ))}
        </ul>
      </div>
    );
  if (d.valid === 0) return <InlineError>The file has no rows of figures.</InlineError>;
  return (
    <section aria-label="What is in the file" className="border-t border-divider pt-4">
      <p className="num">
        {counted(d.rows, 'row', 'rows')}
        {d.range && `, ${formatUkDate(d.range.from)} to ${formatUkDate(d.range.to)}`}. Compare these
        sums with the console before you save.
      </p>
      <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Figure label="Spend" value={formatPence(d.totals.spend_pence)} />
        <Figure label="Sales" value={formatPence(d.totals.sales_pence)} />
        <Figure label="Clicks" value={formatInt(d.totals.clicks)} />
        <Figure label="Orders" value={formatInt(d.totals.orders)} />
      </div>
      {d.days_replaced > 0 && (
        <p className="num mt-3">
          {counted(d.days_replaced, 'day is', 'days are')} here already. This file replaces them, so
          nothing counts twice.
        </p>
      )}
    </section>
  );
}
