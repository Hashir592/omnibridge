import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, TriangleAlert, Unplug } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  websiteApi,
  type Connection,
  type WebsiteConnectionCreated,
  type WebsiteKeys,
} from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { daysFromToday, formatDate, formatDateTime, formatInt } from '../../lib/format.ts';
import { useAmazonConnection } from './amazon.tsx';
import { websiteFormError } from './rules.ts';

/*
 * Website setup (T-0319, WEB-1) and Disconnect for any account. Admins only; every website piece
 * is hidden while the website_connector module is off (the routes answer 404 then). The inbound
 * key and signing secret are shown once, held in this dialog's state only, never stored.
 */

const input =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';

function CopyValue({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-ink-muted">{label}</span>
      <div className="flex items-center gap-2 rounded-ctl border border-border bg-surface px-3 py-2">
        <code className="ref min-w-0 flex-1 text-13 break-all">{value}</code>
        <button
          type="button"
          aria-label={done ? `${label} copied` : `Copy ${label.toLowerCase()}`}
          title={done ? 'Copied' : 'Copy'}
          onClick={() => {
            if ('clipboard' in navigator) void navigator.clipboard.writeText(value);
            setDone(true);
            setTimeout(() => {
              setDone(false);
            }, 1500);
          }}
          className="grid size-7 shrink-0 place-items-center rounded-ctl text-ink-muted hover:bg-hover hover:text-ink"
        >
          {done ? (
            <Check className="size-4 text-success" aria-hidden />
          ) : (
            <Copy className="size-4" aria-hidden />
          )}
        </button>
      </div>
    </div>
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

/** The key and secret, once, with a tick before the dialog can close. */
function KeysOnce({
  keys,
  inboundUrl,
  connectionId,
  acknowledged,
  onAcknowledge,
}: {
  keys: WebsiteKeys;
  inboundUrl?: string | undefined;
  connectionId?: string | undefined;
  acknowledged: boolean;
  onAcknowledge: (v: boolean) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <p className="flex items-start gap-2 text-13">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <span>
          <span className="font-semibold">Copy these now. </span>
          The key and signing secret cannot be shown again. Give them to the website’s developers
          through a safe channel.
        </span>
      </p>
      {inboundUrl && <CopyValue label="Inbound URL" value={inboundUrl} />}
      {connectionId && <CopyValue label="Connection ID" value={connectionId} />}
      <CopyValue label="API key" value={keys.inbound_api_key} />
      <CopyValue label="Signing secret" value={keys.signing_secret} />
      <label className="flex items-start gap-2 text-13">
        <input
          type="checkbox"
          className="mt-0.5 size-4"
          checked={acknowledged}
          onChange={(e) => {
            onAcknowledge(e.target.checked);
          }}
        />
        I have copied the key and the signing secret.
      </label>
    </div>
  );
}

/** Connect a website for one company: then its key and secret, once. */
export function ConnectWebsiteDialog({ onClose }: { onClose: () => void }) {
  const { session } = useAppState();
  const qc = useQueryClient();
  const companies = session?.companies ?? [];
  const [companyId, setCompanyId] = useState(companies[0]?.id ?? '');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<WebsiteConnectionCreated | null>(null);
  const [ack, setAck] = useState(false);

  const close = () => {
    // Once the keys are on screen, the dialog closes only after the tick.
    if (made && !ack) return;
    onClose();
  };
  const submit = async () => {
    const problem = websiteFormError({ name, baseUrl, key });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const r = await websiteApi.create({
      company_id: companyId,
      display_name: name.trim(),
      base_url: baseUrl.trim(),
      outbound_api_key: key,
    });
    setBusy(false);
    if (!r.ok) {
      setError(
        r.status === 400
          ? 'Check the address and the key: the address must start https:// and the key is 16 to 512 characters.'
          : 'The website could not be connected. Try again.',
      );
      return;
    }
    setMade(r.body as WebsiteConnectionCreated);
    setKey('');
    void qc.invalidateQueries();
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
      title={made ? `${made.connection.display_name} connected` : 'Connect a website'}
      description={
        made
          ? 'Its stock is held until the first check of its products is clean.'
          : 'OmniBridge calls the website at its address with its key, and the website calls OmniBridge with the key made here.'
      }
      footer={
        made ? (
          <Button variant="primary" disabled={!ack} onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void submit()}>
              Connect
            </Button>
          </>
        )
      }
    >
      {made ? (
        <KeysOnce
          keys={made.keys}
          inboundUrl={made.settings.inbound_url}
          connectionId={made.settings.connection_id}
          acknowledged={ack}
          onAcknowledge={setAck}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <Field label="Company">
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
          <Field label="Name" hint="For example the shop’s address, as staff know it.">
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
          <Field
            label="Website address"
            hint="Where OmniBridge sends stock and tracking. https:// only."
          >
            <input
              aria-label="Website address"
              inputMode="url"
              placeholder="https://"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
              }}
              className={input}
            />
          </Field>
          <Field
            label="Website’s API key"
            hint="The key the website gave you for OmniBridge’s calls."
          >
            <input
              aria-label="Website’s API key"
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
              }}
              className={input}
            />
          </Field>
          {error && <ErrorLine text={error} />}
        </div>
      )}
    </Dialog>
  );
}

/** A website's settings: the two values its developers need, its address and key, new keys. */
export function WebsiteSettingsDialog({ c, onClose }: { c: Connection; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['connections', c.id, 'website'],
    queryFn: () => websiteApi.settings(c.id),
  });
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [keys, setKeys] = useState<WebsiteKeys | null>(null);
  const [ack, setAck] = useState(false);
  const s = q.data;
  const url = baseUrl ?? s?.base_url ?? '';
  const changed = !!s && (url.trim() !== s.base_url || key !== '');

  const close = () => {
    if (keys && !ack) return;
    onClose();
  };
  const save = async () => {
    if (!s) return;
    const problem = websiteFormError({ name: 'x', baseUrl: url, key, keyOptional: true });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const r = await websiteApi.update(c.id, {
      ...(url.trim() !== s.base_url ? { base_url: url.trim() } : {}),
      ...(key ? { outbound_api_key: key } : {}),
    });
    setBusy(false);
    if (!r.ok) {
      setError('The settings could not be saved. Check the address and the key, then try again.');
      return;
    }
    setKey('');
    setBaseUrl(null);
    void qc.invalidateQueries({ queryKey: ['connections', c.id, 'website'] });
    toast({ title: 'Website settings saved', tone: 'success' });
  };
  const reissue = async () => {
    setBusy(true);
    setError(null);
    const r = await websiteApi.reissueKeys(c.id);
    setBusy(false);
    setAsking(false);
    if (!r.ok) {
      setError('New keys could not be made. The old ones still work. Try again.');
      return;
    }
    setKeys(r.body as WebsiteKeys);
    void qc.invalidateQueries({ queryKey: ['connections', c.id, 'website'] });
  };

  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => {
        if (!o) close();
      }}
      title={keys ? 'New key and signing secret' : `Website settings · ${c.display_name}`}
      footer={
        keys ? (
          <Button variant="primary" disabled={!ack} onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Close</Button>
            <Button variant="primary" disabled={!changed || busy} onClick={() => void save()}>
              Save
            </Button>
          </>
        )
      }
    >
      {keys ? (
        <KeysOnce keys={keys} acknowledged={ack} onAcknowledge={setAck} />
      ) : q.isError ? (
        <ErrorLine text="The website settings could not load. Try again." />
      ) : !s ? (
        <div aria-busy className="h-40" />
      ) : (
        <div className="flex flex-col gap-4">
          <Section title="For the website’s developers">
            <CopyValue label="Inbound URL" value={s.inbound_url} />
            <CopyValue label="Connection ID" value={s.connection_id} />
            <p className="text-13 text-ink-muted">
              API key ending <span className="ref font-medium text-ink">{s.inbound_key_hint}</span>,
              issued {formatDateTime(s.keys_issued_at)}.
            </p>
          </Section>
          <Section title="OmniBridge’s calls to the website">
            <Field label="Website address" hint="https:// only.">
              <input
                aria-label="Website address"
                inputMode="url"
                value={url}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                }}
                className={input}
              />
            </Field>
            <Field
              label="Website’s API key"
              hint={
                s.outbound_key_set
                  ? 'A key is set. Type a new one only to replace it.'
                  : 'No key is set yet.'
              }
            >
              <input
                aria-label="Website’s API key"
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                }}
                className={input}
              />
            </Field>
          </Section>
          <Section title="New key and signing secret">
            {asking ? (
              <div className="flex flex-col gap-2">
                <p className="flex items-start gap-2 text-13">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
                  <span>
                    The current key and secret stop working at once. The website cannot send orders
                    until its developers put the new ones in.
                  </span>
                </p>
                <div className="flex gap-2">
                  <Button variant="danger" disabled={busy} onClick={() => void reissue()}>
                    Make new key and secret
                  </Button>
                  <Button
                    onClick={() => {
                      setAsking(false);
                    }}
                  >
                    Keep the current ones
                  </Button>
                </div>
              </div>
            ) : (
              <div>
                <Button
                  icon={<KeyRound />}
                  onClick={() => {
                    setAsking(true);
                  }}
                >
                  Issue a new key and secret…
                </Button>
              </div>
            )}
          </Section>
          {error && <ErrorLine text={error} />}
        </div>
      )}
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-b border-divider pb-4 last:border-0 last:pb-0">
      <h3 className="text-13 font-semibold">{title}</h3>
      {children}
    </section>
  );
}

/** Disconnect any account: listings end, automatic writes stop, history stays. */
export function DisconnectDialog({ c, onClose }: { c: Connection; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const channel = c.provider === 'amazon' || c.provider === 'ebay' || c.provider === 'website';
  // AMZ-13: a clock that already runs (revoked) is kept; Disconnect starts one only if none runs.
  const running = useAmazonConnection(c).data?.deletion ?? null;
  const left = running ? Math.max(0, daysFromToday(running.delete_at)) : 10;
  const inDays = left === 0 ? 'today' : `in ${String(left)} day${left === 1 ? '' : 's'}`;
  const go = async () => {
    setBusy(true);
    setError(null);
    const r = await websiteApi.disconnect(c.id);
    setBusy(false);
    if (!r.ok) {
      setError('The account could not be disconnected. Try again.');
      return;
    }
    const ended = (r.body as { listings_ended: number }).listings_ended;
    void qc.invalidateQueries();
    toast({
      title: `${c.display_name} disconnected`,
      description:
        c.provider === 'amazon'
          ? `Its data is deleted ${inDays} unless you re-authorise it.`
          : ended > 0
            ? `${formatInt(ended)} listing${ended === 1 ? '' : 's'} ended. Its orders and records are kept.`
            : 'Its orders and records are kept.',
      tone: 'success',
    });
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Disconnect ${c.display_name}?`}
      footer={
        <>
          <Button onClick={onClose}>Keep connected</Button>
          <Button variant="danger" icon={<Unplug />} disabled={busy} onClick={() => void go()}>
            Disconnect
          </Button>
        </>
      }
    >
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-13">
        {channel && <li>Its listings in OmniBridge end.</li>}
        <li>Its automatic writes stop, and its sign-in details are deleted.</li>
        {c.provider === 'amazon' ? (
          // AMZ-13: disconnecting starts the 10-day deletion clock.
          <li>
            All data from this Amazon account is deleted {inDays}
            {running ? ` (${formatDate(running.delete_at)})` : ''}, except the records the law
            keeps, which hold no buyer details.
          </li>
        ) : (
          <li>Its orders, stock history and VAT records are kept.</li>
        )}
      </ul>
      <p className="mt-3 text-13 text-ink-muted">
        {c.provider === 'amazon'
          ? 'Re-authorise it before then to stop the deletion.'
          : 'You can connect it again later.'}
      </p>
      {error && (
        <div className="mt-3">
          <ErrorLine text={error} />
        </div>
      )}
    </Dialog>
  );
}
