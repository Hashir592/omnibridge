import { useQuery } from '@tanstack/react-query';
import { FileText, KeyRound, Loader, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  amazonApi,
  ConsoleError,
  type AmazonConnection,
  type ApiProblem,
  type Connection,
} from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { daysFromToday, formatDate } from '../../lib/format.ts';
import { AMAZON_CHECK_ERROR, amazonConnectError, amazonDeletionText } from './rules.ts';

/*
 * Amazon on Connections (T-0324; AMZ-6, AMZ-12, AMZ-13). Connect sends this tab to Amazon's
 * consent page; the account appears only once Amazon sends the seller back, so giving up leaves
 * nothing behind. Each Amazon card reads its own dates and deletion clock.
 */

const input =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      {text}
    </p>
  );
}

/** AMZ-6 (1): pick the company, name the account, then a full page load to Amazon. */
export function ConnectAmazonDialog({
  onClose,
  go = (url) => {
    window.location.assign(url);
  },
}: {
  onClose: () => void;
  /** Where the browser goes; a parameter for the tests. */
  go?: (url: string) => void;
}) {
  const { session } = useAppState();
  const companies = session?.companies ?? [];
  const [companyId, setCompanyId] = useState(companies[0]?.id ?? '');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (name.trim() === '') {
      setError('Give the account a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await amazonApi.connect({ company_id: companyId, display_name: name.trim() });
      if (r.ok) {
        go((r.body as { redirect_url: string }).redirect_url);
        return; // the page is leaving; stay busy
      }
      setError(amazonConnectError(r.status, (r.body as ApiProblem | undefined)?.code));
    } catch {
      setError(amazonConnectError(0, undefined));
    }
    setBusy(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Connect Amazon"
      description="You sign in to Amazon Seller Central and allow OmniBridge. Amazon then sends you back here."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Opening Amazon…' : 'Continue to Amazon'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Company" hint="The company that sells through this Amazon account.">
          <select
            aria-label="Company"
            value={companyId}
            onChange={(e) => {
              setCompanyId(e.target.value);
            }}
            className={input}
          >
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.tradingName}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Name"
          hint="As staff know the account, for example the shop name and “Amazon UK”."
        >
          <input
            aria-label="Name"
            value={name}
            maxLength={100}
            onChange={(e) => {
              setName(e.target.value);
            }}
            className={input}
          />
        </Field>
        {error && <ErrorLine text={error} />}
      </form>
    </Dialog>
  );
}

/** One Amazon account's dates and deletion clock, read once per card. */
export function useAmazonConnection(c: Pick<Connection, 'id' | 'provider' | 'status'>) {
  return useQuery({
    queryKey: ['connection', c.id, 'amazon'],
    queryFn: () => amazonApi.get(c.id),
    enabled: c.provider === 'amazon',
    retry: (n, e) => !(e instanceof ConsoleError && e.status === 404) && n < 2,
    // AMZ-6 (6): the first check runs within about a minute of connecting; look again until then.
    // A failed check leaves the status `error` (or needs_reauth): stop asking then.
    refetchInterval: (q) =>
      c.status === 'active' &&
      q.state.data &&
      q.state.data.uk_confirmed_at === null &&
      q.state.data.deletion === null
        ? 5_000
        : false,
  });
}

/**
 * The Amazon part of a card. `lastError` is the connection's, when the details sheet has it: the
 * first check's two codes are worded here.
 */
export function AmazonDetails({
  a,
  lastErrorCode,
  onCertificate,
  now = new Date(),
}: {
  a: AmazonConnection;
  lastErrorCode?: string | null | undefined;
  onCertificate: () => void;
  now?: Date;
}) {
  const check = lastErrorCode ? AMAZON_CHECK_ERROR[lastErrorCode] : undefined;
  const d = a.deletion;
  return (
    <div className="border-t border-divider px-5 py-3">
      {d?.deleted_at ? (
        <p className="mb-2 text-13">
          All data from this Amazon account was deleted on {formatDate(d.deleted_at)}, except the
          records the law keeps.{' '}
          <button
            type="button"
            className="inline-flex items-center gap-1 font-medium text-brand-600 hover:underline"
            onClick={onCertificate}
          >
            <FileText className="size-3.5" aria-hidden />
            Download the deletion certificate
          </button>
        </p>
      ) : d ? (
        <p className="mb-2 flex items-start gap-1.5 text-13 text-danger" role="status">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {amazonDeletionText(d, Math.max(0, daysFromToday(d.delete_at, now)))}{' '}
            <span className="num text-ink-muted">Deletion date {formatDate(d.delete_at)}.</span>
          </span>
        </p>
      ) : check ? (
        <p className="mb-2 flex items-start gap-1.5 text-13 text-danger" role="status">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {check}
        </p>
      ) : a.uk_confirmed_at === null ? (
        <p className="mb-2 flex items-center gap-1.5 text-13 text-ink-muted" role="status">
          <Loader className="size-4 shrink-0" aria-hidden />
          Checking the account with Amazon. Nothing is read from it until Amazon UK is confirmed,
          usually within a minute.
        </p>
      ) : null}
      <dl>
        {a.selling_partner_id && (
          <DetailRow label="Seller ID">
            <span className="font-mono text-xs">{a.selling_partner_id}</span>
          </DetailRow>
        )}
        <DetailRow label="Authorised">
          <span className="num">{formatDate(a.authorised_at)}</span>
        </DetailRow>
        {/* AMZ-12's date matters only while no deletion clock runs. */}
        {!d && (
          <DetailRow label="Re-authorise by">
            <ReauthoriseBy at={a.reauthorise_by} now={now} />
          </DetailRow>
        )}
        {a.uk_confirmed_at && (
          <DetailRow label="Amazon UK">
            <span className="num">Confirmed {formatDate(a.uk_confirmed_at)}</span>
          </DetailRow>
        )}
      </dl>
    </div>
  );
}

/** AMZ-12: the 330-day date, with a plain warning from 30 days before it. */
function ReauthoriseBy({ at, now }: { at: string; now: Date }) {
  const days = daysFromToday(at, now);
  if (days > 30) return <span className="num">{formatDate(at)}</span>;
  return (
    <span className="num inline-flex items-center gap-1 font-medium text-danger">
      <KeyRound className="size-3.5" aria-hidden />
      {formatDate(at)}
      {days < 0 ? ', passed' : days === 0 ? ', today' : `, ${String(days)} days`}
    </span>
  );
}
