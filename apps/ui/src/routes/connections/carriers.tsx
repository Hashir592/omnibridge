import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { carrierSetupApi, shippingApi, type Connection, type ServiceCost } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatPence } from '../../lib/format.ts';
import { evriCodeFrom, parsePounds } from './rules.ts';

/*
 * Carrier setup on Connections (T-0320, admins): Evri connects with a one-time code copied from
 * the address bar after signing in on Evri's page; an account that needs it is re-authorised
 * the same way. Label costs are per service, in pence excluding VAT, with the VAT rate.
 */

const input =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';

function problemText(status: number, body: unknown): string {
  const b = body as { code?: string; detail?: string } | undefined;
  if (b?.detail) return b.detail;
  if (status === 400)
    return 'That is not an Evri code. Copy everything after code= in the address bar.';
  return 'Evri could not be reached. Try again.';
}

function CodeSteps() {
  const url = useQuery({
    queryKey: ['connections', 'evri-url'],
    queryFn: carrierSetupApi.evriAuthoriseUrl,
  });
  return (
    <ol className="flex list-decimal flex-col gap-2 pl-5 text-13">
      <li>
        Open Evri’s sign-in page and sign in with the Evri business account.{' '}
        {url.data && (
          <a
            href={url.data}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 font-medium text-brand-600 hover:underline"
          >
            Open Evri <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
      </li>
      <li>
        After signing in, Evri sends you to a page that may show an error. Copy the code from the
        address bar (after <span className="ref">code=</span>). It works once, within 72 hours.
      </li>
      <li>Paste it below.</li>
    </ol>
  );
}

/** Connect a new Evri account for one company. */
export function ConnectEvriDialog({ onClose }: { onClose: () => void }) {
  const { session } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const companies = session?.companies ?? [];
  const [companyId, setCompanyId] = useState(companies[0]?.id ?? '');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const auth = evriCodeFrom(code);
    if (!name.trim()) {
      setError('Give the account a name, for example “Evri · Harbour”.');
      return;
    }
    if (!auth) {
      setError('That is not an Evri code. Copy everything after code= in the address bar.');
      return;
    }
    setBusy(true);
    setError(null);
    const r = await carrierSetupApi.connectEvri({
      company_id: companyId,
      display_name: name.trim(),
      auth_code: auth,
    });
    setBusy(false);
    if (!r.ok) {
      setError(problemText(r.status, r.body));
      return;
    }
    void qc.invalidateQueries();
    toast({ title: `${(r.body as Connection).display_name} connected`, tone: 'success' });
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Connect Evri"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            Connect
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <CodeSteps />
        <Field
          label="Company"
          hint="Labels are bought for this company. Every company can ship with it."
        >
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
        <Field label="Name">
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
        <Field label="Evri code">
          <input
            aria-label="Evri code"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setCode(e.target.value);
            }}
            className={`${input} ref`}
          />
        </Field>
        {error && <ErrorLine text={error} />}
      </div>
    </Dialog>
  );
}

/** Re-authorise an Evri account that needs it, with a fresh code. */
export function ReauthoriseEvriDialog({ c, onClose }: { c: Connection; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const auth = evriCodeFrom(code);
    if (!auth) {
      setError('That is not an Evri code. Copy everything after code= in the address bar.');
      return;
    }
    setBusy(true);
    setError(null);
    const r = await carrierSetupApi.reauthoriseEvri(c.id, auth);
    setBusy(false);
    if (!r.ok) {
      setError(problemText(r.status, r.body));
      return;
    }
    void qc.invalidateQueries();
    toast({ title: `${c.display_name} re-authorised`, tone: 'success' });
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Re-authorise ${c.display_name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            Re-authorise
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <CodeSteps />
        <Field label="Evri code">
          <input
            aria-label="Evri code"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setCode(e.target.value);
            }}
            className={`${input} ref`}
          />
        </Field>
        {error && <ErrorLine text={error} />}
      </div>
    </Dialog>
  );
}

/** The label cost per service of one carrier account, ex VAT, with its VAT rate. */
export function LabelCostsDialog({ c, onClose }: { c: Connection; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const carriers = useQuery({
    queryKey: ['shipping', 'carriers', 'setup'],
    queryFn: shippingApi.carriers,
  });
  const costs = useQuery({
    queryKey: ['connections', c.id, 'costs'],
    queryFn: () => carrierSetupApi.costs(c.id),
  });
  const services = carriers.data?.find((x) => x.id === c.id)?.services ?? [];
  const [edits, setEdits] = useState<Record<string, { cost: string; vat: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const row = (code: string) => {
    const e = edits[code];
    if (e) return e;
    const saved = costs.data?.find((x) => x.service_code === code);
    return {
      cost: saved ? (saved.cost_pence / 100).toFixed(2) : '',
      vat: saved ? String(saved.vat_rate_bp / 100) : '20',
    };
  };
  const save = async () => {
    const items: ServiceCost[] = [];
    for (const s of services) {
      const r = row(s.code);
      if (r.cost.trim() === '') continue;
      const pence = parsePounds(r.cost);
      const vat = Number(r.vat);
      if (pence === null) {
        setError(`The cost for ${s.name} is not an amount in pounds.`);
        return;
      }
      if (!Number.isFinite(vat) || vat < 0 || vat > 100 || Math.round(vat * 100) !== vat * 100) {
        setError(`The VAT rate for ${s.name} is a percentage from 0 to 100.`);
        return;
      }
      items.push({ service_code: s.code, cost_pence: pence, vat_rate_bp: Math.round(vat * 100) });
    }
    setBusy(true);
    setError(null);
    const r = await carrierSetupApi.saveCosts(c.id, items);
    setBusy(false);
    if (!r.ok) {
      setError('The costs could not be saved. Try again.');
      return;
    }
    void qc.invalidateQueries({ queryKey: ['connections', c.id, 'costs'] });
    toast({ title: 'Label costs saved', tone: 'success' });
    onClose();
  };
  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Label costs · ${c.display_name}`}
      description="What each label costs you, excluding VAT. Profit uses these; leave a service empty if you do not use it."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || !costs.data} onClick={() => void save()}>
            Save costs
          </Button>
        </>
      }
    >
      {!costs.data || !carriers.data ? (
        <div aria-busy className="h-32" />
      ) : (
        <table aria-label="Label cost per service" className="w-full text-13">
          <thead>
            <tr className="border-b border-divider text-left text-xs text-ink-muted">
              <th className="py-2 font-medium">Service</th>
              <th className="py-2 font-medium">Cost ex VAT (£)</th>
              <th className="py-2 font-medium">VAT rate (%)</th>
              <th className="py-2 text-right font-medium">Inc VAT</th>
            </tr>
          </thead>
          <tbody>
            {services.map((s) => {
              const r = row(s.code);
              const pence = parsePounds(r.cost);
              const vat = Number(r.vat);
              return (
                <tr key={s.code} className="border-b border-divider last:border-0">
                  <td className="py-2 pr-3">{s.name}</td>
                  <td className="py-2 pr-3">
                    <input
                      aria-label={`Cost of ${s.name} excluding VAT, in pounds`}
                      inputMode="decimal"
                      value={r.cost}
                      onChange={(e) => {
                        setEdits({ ...edits, [s.code]: { ...r, cost: e.target.value } });
                      }}
                      className={`${input} num w-28`}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <input
                      aria-label={`VAT rate for ${s.name}, percent`}
                      inputMode="decimal"
                      value={r.vat}
                      onChange={(e) => {
                        setEdits({ ...edits, [s.code]: { ...r, vat: e.target.value } });
                      }}
                      className={`${input} num w-20`}
                    />
                  </td>
                  <td className="num py-2 text-right text-ink-muted">
                    {pence !== null && Number.isFinite(vat)
                      ? formatPence(pence + Math.round((pence * vat) / 100))
                      : '-'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {error && (
        <div className="mt-3">
          <ErrorLine text={error} />
        </div>
      )}
    </Dialog>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      {text}
    </p>
  );
}
