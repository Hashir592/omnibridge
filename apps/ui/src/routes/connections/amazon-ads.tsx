/*
 * Amazon Ads on Connections (T-0333; ADS-1, ADS-2, AD-5). Connecting sends this tab to Amazon's
 * consent page. Once Amazon has listed the UK profiles, the admin picks the ones OmniBridge works
 * with and says which seller account each belongs to.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { KeyRound, ListChecks, Loader, RefreshCw, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { ApiProblem, Connection } from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { daysFromToday, formatDate } from '../../lib/format.ts';
import { amazonAdsApi, AdsError, type AmazonAdsConnection } from '../advertising/api.ts';
import { freshnessText } from '../advertising/rules.ts';
import {
  adsConnectError,
  adsDeletionText,
  profilesError,
  removedProfiles,
  type ProfilePick,
} from './amazon-ads-rules.ts';

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      {text}
    </p>
  );
}

/** ADS-2: the company and a name, then a full page load to Amazon. */
export function ConnectAmazonAdsDialog({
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
  const [companyId, setCompanyId] = useState<string | null>(companies[0]?.id ?? null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (name.trim() === '' || companyId === null) {
      setError('Give the account a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await amazonAdsApi.connect({ company_id: companyId, display_name: name.trim() });
      if (r.ok) {
        go((r.body as { redirect_url: string }).redirect_url);
        return; // the page is leaving; stay busy
      }
      setError(adsConnectError(r.status, (r.body as ApiProblem | undefined)?.code));
    } catch {
      setError(adsConnectError(0, undefined));
    }
    setBusy(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Connect Amazon Ads"
      description="You sign in to Amazon Ads and allow OmniBridge. Amazon then sends you back here to pick the Ads profiles."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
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
        <Field label="Company" hint="The company whose adverts these are.">
          <Select
            label="Company"
            options={companies.map((c) => ({ value: c.id, label: c.tradingName }))}
            value={companyId}
            onChange={setCompanyId}
          />
        </Field>
        <Field label="Name" hint="As staff know the account, for example the shop name and “Ads”.">
          <Input value={name} maxLength={100} onChange={setName} />
        </Field>
        {error && <ErrorLine text={error} />}
      </form>
    </Dialog>
  );
}

/** One Ads account's consent, profiles and clock. Read again while Amazon lists the profiles. */
export function useAdsConnection(c: Pick<Connection, 'id' | 'provider'>) {
  return useQuery({
    queryKey: ['connection', c.id, 'amazon-ads'],
    queryFn: () => amazonAdsApi.get(c.id),
    enabled: c.provider === 'amazon_ads',
    retry: (n, e) => !(e instanceof AdsError && e.status === 404) && n < 2,
    refetchInterval: (q) => (q.state.data?.profiles_state === 'reading' ? 3_000 : false),
  });
}

/** The Amazon Ads part of a card: the clock, the profiles, and when the consent ends. */
export function AmazonAdsDetails({
  c,
  a,
  onPick,
  now = new Date(),
}: {
  c: Pick<Connection, 'id' | 'status'>;
  a: AmazonAdsConnection;
  onPick: () => void;
  now?: Date;
}) {
  const d = a.deletion;
  const picked = a.profiles.filter((p) => p.picked);
  return (
    <div className="border-t border-divider px-5 py-3">
      {d?.deleted_at ? (
        <p className="mb-2 text-13">
          All data from this Amazon Ads account was deleted on {formatDate(d.deleted_at)}.
        </p>
      ) : d ? (
        <p className="mb-2 flex items-start gap-1.5 text-13 text-danger" role="status">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {adsDeletionText(d, Math.max(0, daysFromToday(d.delete_at, now)))}{' '}
            <span className="num text-ink-muted">Deletion date {formatDate(d.delete_at)}.</span>
          </span>
        </p>
      ) : (
        <ProfilesState c={c} a={a} onPick={onPick} />
      )}
      <dl>
        {picked.map((p) => (
          <DetailRow key={p.amazon_profile_id} label={p.name ?? `Profile ${p.amazon_profile_id}`}>
            {p.freshness ? freshnessText(p.freshness, now) : 'Nothing read yet'}
            {!p.can_edit && <span className="block text-xs text-ink-muted">Read only</span>}
          </DetailRow>
        ))}
        <DetailRow label="Authorised">
          <span className="num">{formatDate(a.authorised_at)}</span>
        </DetailRow>
        {!d && (
          <DetailRow label="Consent ends">
            <ConsentEnds a={a} now={now} />
          </DetailRow>
        )}
      </dl>
    </div>
  );
}

function ProfilesState({
  c,
  a,
  onPick,
}: {
  c: Pick<Connection, 'id' | 'status'>;
  a: AmazonAdsConnection;
  onPick: () => void;
}) {
  const again = useRefreshProfiles(c.id);
  if (a.profiles_state === 'reading')
    return (
      <p className="mb-2 flex items-center gap-1.5 text-13 text-ink-muted" role="status">
        <Loader className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden />
        Asking Amazon for the Ads profiles. This takes up to a minute.
      </p>
    );
  const retry = (
    <Button size="sm" icon={<RefreshCw />} busy={again.busy} onClick={() => void again.go()}>
      Read profiles again
    </Button>
  );
  if (a.profiles_state === 'failed')
    return (
      <div className="mb-3 flex flex-col items-start gap-2">
        <ErrorLine text="Amazon did not give the list of Ads profiles. Try again in a few minutes." />
        {retry}
      </div>
    );
  if (a.profiles.length === 0)
    return (
      <div className="mb-3 flex flex-col items-start gap-2 text-13">
        <p>
          This Amazon sign-in has no UK Ads profile. Sign in with the account that runs the UK
          adverts, or make the profile at Amazon and read the list again.
        </p>
        {retry}
      </div>
    );
  if (a.profiles.some((p) => p.picked)) return null;
  return (
    <div className="mb-3 flex flex-col items-start gap-2 text-13">
      <p className="flex items-start gap-1.5" role="status">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        No Ads profile is chosen yet, so nothing is read.
      </p>
      <Button size="sm" variant="primary" icon={<ListChecks />} onClick={onPick}>
        Choose profiles
      </Button>
    </div>
  );
}

function useRefreshProfiles(id: string) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    const r = await amazonAdsApi.refresh(id).catch(() => undefined);
    setBusy(false);
    if (r?.ok) qc.setQueryData(['connection', id, 'amazon-ads'], r.body);
    else
      toast({
        title: 'The Ads profiles could not be read',
        description: 'Try again in a few minutes.',
        tone: 'error',
      });
  };
  return { busy, go };
}

/** Amazon ends a consent after 365 days; `warn_at` is 30 days before (AD-5). */
function ConsentEnds({ a, now }: { a: AmazonAdsConnection; now: Date }) {
  const at = a.consent_ends_at;
  if (now.toISOString() < a.warn_at) return <span className="num">{formatDate(at)}</span>;
  const days = daysFromToday(at, now);
  return (
    <span className="num inline-flex items-center gap-1 font-medium text-danger">
      <KeyRound className="size-3.5" aria-hidden />
      {formatDate(at)}
      {days < 0 ? ', passed' : days === 0 ? ', today' : `, ${String(days)} days`}
    </span>
  );
}

const NO_ACCOUNT = 'none';

/** ADS-2: pick the profiles and the seller account of each. Leaving one out deletes its data. */
export function AdsProfilesDialog({
  c,
  a,
  sellers,
  onClose,
}: {
  c: Connection;
  a: AmazonAdsConnection;
  /** The Amazon seller accounts of the same company. */
  sellers: Connection[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const again = useRefreshProfiles(c.id);
  const reading = again.busy || a.profiles_state === 'reading';
  // What was changed here, over what Amazon listed last: reading the list again may add profiles.
  const [changed, setChanged] = useState<Record<string, Partial<ProfilePick>>>({});
  const picks = a.profiles.map((p): ProfilePick => ({
    id: p.amazon_profile_id,
    // The only profile there is needs no hunting for: it starts ticked.
    on: p.picked || a.profiles.length === 1,
    account: p.amazon_account_id,
    ...changed[p.amazon_profile_id],
  }));
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const removed = removedProfiles(a.profiles, picks);
  const change = (id: string, patch: Partial<ProfilePick>) => {
    setChanged((all) => ({ ...all, [id]: { ...all[id], ...patch } }));
  };

  const save = async (delete_removed: boolean) => {
    if (removed.length > 0 && !delete_removed) {
      setAsking(true);
      return;
    }
    setBusy(true);
    setError(null);
    const r = await amazonAdsApi
      .setProfiles(c.id, {
        profiles: picks
          .filter((p) => p.on)
          .map((p) => ({ amazon_profile_id: p.id, amazon_account_id: p.account })),
        delete_removed,
      })
      .catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setAsking(false);
      setError(profilesError(r?.status ?? 0, (r?.body as ApiProblem | undefined)?.code));
      return;
    }
    qc.setQueryData(['connection', c.id, 'amazon-ads'], r.body);
    void qc.invalidateQueries({ queryKey: ['ads'] });
    toast({
      title: 'Ads profiles saved',
      description: 'The newest days are read first, then the older ones.',
      tone: 'success',
    });
    onClose();
  };

  const names = removed.map((p) => p.name ?? `Profile ${p.amazon_profile_id}`).join(', ');
  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={asking ? 'Delete the Ads data of a profile?' : 'Choose Ads profiles'}
      description={
        asking
          ? undefined
          : 'OmniBridge reads and edits only the profiles you tick. Each belongs to one Amazon seller account, so its spend lands in that account’s profit.'
      }
      footer={
        asking ? (
          <>
            <Button
              onClick={() => {
                setAsking(false);
              }}
            >
              Keep them
            </Button>
            <Button variant="danger" busy={busy} onClick={() => void save(true)}>
              Delete the Ads data
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              busy={busy}
              disabled={reading}
              onClick={() => void save(false)}
            >
              Save profiles
            </Button>
          </>
        )
      }
    >
      {asking ? (
        <p>
          You left out <strong className="font-semibold">{names}</strong>. Its campaigns, figures,
          rules and change list are deleted from OmniBridge at once, and this cannot be undone.
          Nothing changes at Amazon.
        </p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-divider border-y border-divider">
            {a.profiles.map((p) => {
              const pick = picks.find((x) => x.id === p.amazon_profile_id);
              const label = p.name ?? `Profile ${p.amazon_profile_id}`;
              return (
                <li
                  key={p.amazon_profile_id}
                  className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4"
                >
                  <label className="flex min-w-0 flex-1 items-start gap-2.5">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0"
                      checked={pick?.on ?? false}
                      onChange={(e) => {
                        change(p.amazon_profile_id, { on: e.target.checked });
                      }}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">{label}</span>
                      <span className="num block text-xs text-ink-muted">
                        Amazon profile {p.amazon_profile_id}
                        {p.can_edit ? '' : '. Read only: this sign-in may not change adverts'}
                      </span>
                    </span>
                  </label>
                  <div className="w-full sm:w-64">
                    <Select
                      label={`Seller account of ${label}`}
                      disabled={!pick?.on}
                      options={[
                        ...sellers.map((s) => ({ value: s.id, label: s.display_name })),
                        { value: NO_ACCOUNT, label: 'Not connected here' },
                      ]}
                      value={pick?.account ?? NO_ACCOUNT}
                      onChange={(v) => {
                        change(p.amazon_profile_id, {
                          account: v === null || v === NO_ACCOUNT ? null : v,
                        });
                      }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button size="sm" icon={<RefreshCw />} busy={reading} onClick={() => void again.go()}>
              Read profiles again
            </Button>
            <span className="text-13 text-ink-muted" role="status">
              {reading
                ? 'Asking Amazon for the list. This takes up to a minute.'
                : a.profiles_state === 'failed'
                  ? 'Amazon did not give the list. Try again in a few minutes.'
                  : 'For a profile that is new at Amazon.'}
            </span>
          </div>
          <p className="mt-3 text-xs text-ink-muted">
            The seller account is suggested from Amazon’s seller ID. Without one, the spend counts
            for the company and not for an account.
          </p>
          {error && (
            <div className="mt-3">
              <ErrorLine text={error} />
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}

/** Where the figures are, once a profile is picked. */
export function AdsFiguresLink() {
  return (
    <Link
      to="/advertising"
      className="inline-flex h-8 items-center px-2 text-13 font-medium text-brand-600 hover:underline"
    >
      See the adverts
    </Link>
  );
}
