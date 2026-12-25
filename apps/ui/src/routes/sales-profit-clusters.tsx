/**
 * The clusters of Sales & Profit (PRF-3): named groups of channel accounts, which an admin makes and
 * changes here. Accounts come by name; nothing compares or ranks them (EBAY-11).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import type { ChannelAccount } from '../app/types.ts';
import type { ApiProblem, ApiReply } from '../auth/api.ts';
import { ChannelLogo } from '../components/channelLogos.tsx';
import { Button, IconButton } from '../kit/Button.tsx';
import { ConfirmDialog, Sheet } from '../kit/Dialog.tsx';
import { Field, Input } from '../kit/Field.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { useToast } from '../kit/Toast.tsx';
import { InlineError } from './catalogue/parts.tsx';
import { refusalText } from './catalogue/rules.ts';
import { profitApi, type ProfitCluster } from './sales-profit-api.ts';
import { clusterProblems, counted, isChannel, type ClusterForm } from './sales-profit-rules.ts';

const LOST_REPLY =
  'The server did not answer. The change may have gone through. Check the list before trying again.';

/** Every write changes the breakdown too, so all of Sales & Profit is read again. */
function useRefresh() {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: ['sales-profit'] });
}

export function ProfitClusters() {
  const { session, persona } = useAppState();
  const admin = session?.user.isAdmin ?? false;
  const accounts = session?.channelAccounts ?? [];
  const refresh = useRefresh();
  const toast = useToast();
  const [editing, setEditing] = useState<ProfitCluster | 'new' | null>(null);
  const [removing, setRemoving] = useState<ProfitCluster | null>(null);
  const q = useQuery({
    queryKey: ['sales-profit', 'clusters', persona],
    queryFn: profitApi.clusters,
  });
  const clusters = q.data;

  const remove = async (c: ProfitCluster) => {
    const r = await profitApi.deleteCluster(c.id).catch(() => null);
    // Gone already is what was asked for.
    if (r?.ok || r?.status === 404) toast({ title: `${c.name} deleted`, tone: 'success' });
    else
      toast({
        title: r ? `${c.name} could not be deleted` : 'Deletion not confirmed',
        description: r ? refusalText(r, 'Try again.') : LOST_REPLY,
        tone: 'error',
      });
    refresh();
  };

  if (q.isError && !editing)
    return (
      <ErrorState
        title="The clusters could not load"
        body="The server did not answer. Try again."
        action={{ label: 'Try again', onClick: () => void q.refetch() }}
      />
    );
  if (!clusters) return <div aria-busy className="h-32 border-t border-divider" />;

  const grouped = new Set(clusters.flatMap((c) => c.channel_accounts.map((a) => a.id)));
  const rest = accounts.filter((a) => !grouped.has(a.id));
  return (
    <section aria-label="Clusters" className="border-t border-divider px-5 pt-4 pb-5">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div>
          <h3 className="text-sm font-semibold">Clusters</h3>
          <p className="mt-0.5 text-13 text-ink-muted">
            Groups of channel accounts whose figures you want to see together.
          </p>
        </div>
        {admin && clusters.length > 0 && (
          <Button
            size="sm"
            icon={<Plus />}
            onClick={() => {
              setEditing('new');
            }}
          >
            New cluster
          </Button>
        )}
      </div>
      {clusters.length === 0 ? (
        <EmptyState
          title="No clusters yet"
          body={
            admin
              ? 'Put channel accounts in a group, for example all accounts of one brand.'
              : 'An admin can put channel accounts in groups here.'
          }
          {...(admin
            ? {
                action: {
                  label: 'New cluster',
                  onClick: () => {
                    setEditing('new');
                  },
                },
              }
            : {})}
        />
      ) : (
        <ul className="mt-3 divide-y divide-divider border-y border-divider">
          {clusters.map((c) => (
            <li
              key={c.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[220px_minmax(0,1fr)_auto]"
            >
              <span className="text-13 font-medium break-words">{c.name}</span>
              <span className="col-span-2 row-start-2 flex min-w-0 flex-wrap gap-x-5 gap-y-1 sm:col-span-1 sm:row-start-auto">
                {c.channel_accounts.map((a) => (
                  <AccountName key={a.id} name={a.name} channel={a.provider} />
                ))}
              </span>
              {admin && (
                <span className="flex gap-1">
                  <IconButton
                    label={`Change ${c.name}`}
                    icon={<Pencil />}
                    onClick={() => {
                      setEditing(c);
                    }}
                  />
                  <IconButton
                    label={`Delete ${c.name}`}
                    icon={<Trash2 />}
                    onClick={() => {
                      setRemoving(c);
                    }}
                  />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {clusters.length > 0 && rest.length > 0 && (
        <p className="mt-3 text-13 text-ink-muted">
          In no cluster:{' '}
          {rest
            .map((a) => a.name)
            .sort((a, b) => a.localeCompare(b))
            .join(', ')}
        </p>
      )}
      {editing && (
        <ClusterSheet
          key={editing === 'new' ? 'new' : editing.id}
          opened={editing === 'new' ? undefined : editing}
          clusters={clusters}
          accounts={accounts}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
      {removing && (
        <ConfirmDialog
          open
          destructive
          onOpenChange={() => {
            setRemoving(null);
          }}
          title={`Delete ${removing.name}?`}
          description="Only the group goes. Its accounts and their figures stay, in no cluster."
          confirmLabel="Delete cluster"
          onConfirm={() => void remove(removing)}
        />
      )}
    </section>
  );
}

function AccountName({ name, channel }: { name: string; channel: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-13">
      <span aria-hidden className="grid size-[18px] shrink-0 place-items-center">
        {isChannel(channel) && <ChannelLogo channel={channel} />}
      </span>
      <span className="break-words">{name}</span>
    </span>
  );
}

function ClusterSheet({
  opened,
  clusters,
  accounts,
  onClose,
}: {
  /** The cluster as it was when the form opened; none makes a new one. */
  opened: ProfitCluster | undefined;
  /** As they are now, so a refusal that reads them again shows what somebody else changed. */
  clusters: ProfitCluster[];
  accounts: ChannelAccount[];
  onClose: () => void;
}) {
  const { company } = useAppState();
  const refresh = useRefresh();
  const toast = useToast();
  const accountsHint = useId();
  const [form, setForm] = useState<ClusterForm>({
    name: opened?.name ?? '',
    accountIds: opened?.channel_accounts.map((a) => a.id) ?? [],
  });
  const [errors, setErrors] = useState<Partial<Record<keyof ClusterForm, string>>>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The version the form was filled from, or the newer one the user was told about. */
  const [version, setVersion] = useState(opened?.version ?? 0);
  const latest = clusters.find((c) => c.id === opened?.id);
  const changedMeanwhile = latest !== undefined && latest.version !== version;

  /** The other cluster an account is in: it can be in one only. */
  const elsewhere = new Map(
    clusters
      .filter((c) => c.id !== opened?.id)
      .flatMap((c) => c.channel_accounts.map((a) => [a.id, c.name] as const)),
  );
  const companies = [...new Set(accounts.map((a) => a.companyId))]
    .map((id) => ({
      id,
      name: company(id)?.tradingName ?? 'Another company',
      accounts: accounts
        .filter((a) => a.companyId === id)
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const save = async () => {
    const found = clusterProblems(form);
    setErrors(found);
    setRefusal(null);
    if (Object.keys(found).length > 0) return;
    const body = { name: form.name.trim(), channel_account_ids: form.accountIds };
    const expected = latest?.version ?? version;
    setVersion(expected);
    setBusy(true);
    let r: ApiReply<ProfitCluster> | null = null;
    try {
      r = opened
        ? await profitApi.updateCluster(opened.id, { ...body, expected_version: expected })
        : await profitApi.createCluster(body);
    } catch {
      // No answer: said below.
    }
    setBusy(false);
    if (r?.ok) {
      toast({ title: `${body.name} saved`, tone: 'success' });
      refresh();
      onClose();
      return;
    }
    // Somebody else was first: read the clusters again behind the form. What was typed stays.
    if (!r || r.status === 409 || r.status === 404) refresh();
    setRefusal(
      r === null
        ? LOST_REPLY
        : (r.body as ApiProblem | undefined)?.code === 'version_conflict'
          ? 'Somebody else changed this cluster meanwhile. What you typed is still here: check it, then save again to put it over theirs.'
          : r.status === 404
            ? opened
              ? 'This cluster, or one of its accounts, is gone. Close this and look at the list.'
              : 'One of these accounts is gone. Close this and try again.'
            : refusalText(r, 'The cluster could not be saved. Try again.'),
    );
  };

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
      title={opened ? 'Change this cluster' : 'New cluster'}
      description="An account can be in one cluster, so the clusters add up to the total."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {opened ? 'Save change' : 'Save cluster'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <Field label="Name" required error={errors.name}>
          <Input
            value={form.name}
            onChange={(name) => {
              setForm((f) => ({ ...f, name }));
            }}
            maxLength={80}
          />
        </Field>
        <fieldset
          className="flex flex-col gap-4"
          aria-describedby={errors.accountIds ? accountsHint : undefined}
        >
          <legend className="mb-2 text-13 font-medium">
            Channel accounts{' '}
            <span className="font-normal text-ink-muted">
              {counted(form.accountIds.length, 'chosen', 'chosen')}
            </span>
          </legend>
          {companies.map((co) => (
            <div key={co.id} role="group" aria-label={co.name}>
              <p className="border-b border-divider pb-1.5 text-xs text-ink-muted">{co.name}</p>
              {co.accounts.map((a) => {
                const on = form.accountIds.includes(a.id);
                const other = elsewhere.get(a.id);
                return (
                  <label
                    key={a.id}
                    className="flex min-h-10 items-center gap-3 border-b border-divider py-2 text-13 has-disabled:text-ink-muted"
                  >
                    <input
                      type="checkbox"
                      className="size-4 shrink-0"
                      checked={on}
                      // One that is on stays free to take off, also when it went elsewhere meanwhile.
                      disabled={other !== undefined && !on}
                      onChange={(e) => {
                        const add = e.target.checked;
                        setForm((f) => ({
                          ...f,
                          accountIds: add
                            ? [...f.accountIds, a.id]
                            : f.accountIds.filter((id) => id !== a.id),
                        }));
                      }}
                    />
                    <span className="min-w-0 flex-1">
                      <AccountName name={a.name} channel={a.channel} />
                    </span>
                    {other !== undefined && (
                      <span className="max-w-[45%] text-right text-xs text-ink-muted">
                        In {other}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          ))}
          {errors.accountIds && (
            <div id={accountsHint}>
              <InlineError>{errors.accountIds}</InlineError>
            </div>
          )}
        </fieldset>
        {refusal ? (
          <InlineError>{refusal}</InlineError>
        ) : (
          changedMeanwhile && (
            <InlineError>
              Somebody else changed this cluster meanwhile. Saving puts yours over theirs.
            </InlineError>
          )
        )}
      </div>
    </Sheet>
  );
}
