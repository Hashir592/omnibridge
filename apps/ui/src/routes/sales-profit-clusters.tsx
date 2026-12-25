import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import type { ApiProblem } from '../auth/api.ts';
import { ChannelMark } from '../components/badges.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { useWrite } from '../components/SaveForm.tsx';
import { Button } from '../kit/Button.tsx';
import { ConfirmDialog, Dialog } from '../kit/Dialog.tsx';
import { Field, Input } from '../kit/Field.tsx';
import { ErrorState } from '../kit/states.tsx';
import { useToast } from '../kit/Toast.tsx';
import { cn } from '../lib/cn.ts';
import { InlineError } from './catalogue/parts.tsx';
import { profitApi, type ProfitCluster } from './sales-profit-api.ts';
import { clusterErrors, counted } from './sales-profit-rules.ts';

const LOST =
  'The server did not answer. The change may have gone through. Check the list before trying again.';

export function ManageClusters() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        icon={<FolderOpen />}
        onClick={() => {
          setOpen(true);
        }}
      >
        Manage clusters
      </Button>
      {open && (
        <ClusterDialog
          close={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function ClusterDialog({ close }: { close: () => void }) {
  const { persona, session, company } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const formId = useId();
  const list = useQuery({ queryKey: ['profit-clusters', persona], queryFn: profitApi.clusters });
  // Keep the version with the text the admin started from, even if the list refetches.
  const [editing, setEditing] = useState<ProfitCluster | 'new' | null>(null);
  const [deleting, setDeleting] = useState<ProfitCluster | null>(null);
  const [name, setName] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [tried, setTried] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['profit-clusters', persona] });
    void qc.invalidateQueries({
      queryKey: ['sales-profit', 'breakdown', persona],
      predicate: (q) => q.queryKey[4] === 'cluster',
    });
  };
  const { error, setError, run } = useWrite<ProfitCluster>(setBusy, refresh);
  const start = (cluster: ProfitCluster | 'new' | null) => {
    setEditing(cluster);
    const existing = cluster === 'new' ? null : cluster;
    setName(existing?.name ?? '');
    setIds(existing?.channel_accounts.map((a) => a.id) ?? []);
    setError(undefined);
    setStale(false);
    setTried(false);
  };
  const current = editing === 'new' ? null : editing;
  const reload = async () => {
    if (!current) return;
    const result = await list.refetch();
    if (result.isError) {
      setError('The latest version could not load. Try again.');
      return;
    }
    const latest = result.data?.find((c) => c.id === current.id);
    if (latest) start(latest);
    else setError('This cluster no longer exists. Cancel to go back to the list.');
  };
  const finished = (title: string) => {
    toast({ title, tone: 'success' });
    start(null);
    refresh();
  };
  const { nameError, accountsError } = clusterErrors(name, ids.length);
  const save = () => {
    setTried(true);
    if (stale || nameError || accountsError) return;
    const input = { name: name.trim(), channel_account_ids: ids };
    void run(
      () =>
        current
          ? profitApi.updateCluster(current.id, { ...input, expected_version: current.version })
          : profitApi.createCluster(input),
      LOST,
      (r) => {
        if (r.ok) {
          finished('Cluster saved');
          return undefined;
        }
        const problem = r.body as ApiProblem | undefined;
        if (r.status === 409 && problem?.code === 'version_conflict') {
          setStale(true);
          return 'Somebody else changed this cluster. Load the latest version to replace your draft.';
        }
        return (
          problem?.detail ??
          'The cluster could not be saved. Check the name and accounts and try again.'
        );
      },
    );
  };
  const remove = () => {
    if (!deleting) return;
    void run(
      () => profitApi.deleteCluster(deleting.id),
      LOST,
      (r) => {
        if (!r.ok)
          return (
            (r.body as ApiProblem | undefined)?.detail ??
            'The cluster could not be deleted. Check the list and try again.'
          );
        finished('Cluster deleted');
        return undefined;
      },
    );
  };
  const taken = new Map<string, string>();
  for (const c of list.data ?? []) {
    if (c.id !== current?.id) for (const a of c.channel_accounts) taken.set(a.id, c.name);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      title={editing ? (current ? 'Edit cluster' : 'New cluster') : 'Manage clusters'}
      description={
        editing
          ? 'An account can belong to one cluster at a time.'
          : 'Group accounts across your companies without changing their figures.'
      }
      footer={
        editing ? (
          <>
            <Button
              disabled={busy}
              onClick={() => {
                start(null);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" form={formId} variant="primary" busy={busy} disabled={stale}>
              Save cluster
            </Button>
          </>
        ) : (
          <Button
            icon={<Plus />}
            variant="primary"
            disabled={!list.data || list.isError || busy}
            onClick={() => {
              start('new');
            }}
          >
            New cluster
          </Button>
        )
      }
    >
      {editing ? (
        <form
          id={formId}
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <Field label="Cluster name" required error={tried ? nameError : undefined}>
            <Input value={name} disabled={busy} onChange={setName} />
          </Field>
          <fieldset className="min-w-0" disabled={busy}>
            <legend className="mb-2 w-full font-medium">
              Channel accounts{' '}
              <span className="num float-right text-xs text-ink-muted">{ids.length} selected</span>
            </legend>
            {tried && accountsError && <InlineError>{accountsError}</InlineError>}
            {!session?.channelAccounts.length && <p>No channel accounts are available.</p>}
            <div className="divide-y divide-divider rounded-ctl border border-border">
              {session?.channelAccounts.map((a) => {
                const owner = taken.get(a.id);
                const checked = ids.includes(a.id);
                return (
                  <label
                    key={a.id}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5',
                      owner ? 'bg-rail text-ink-muted' : 'cursor-pointer hover:bg-hover',
                      checked && 'bg-selected',
                    )}
                  >
                    <input
                      type="checkbox"
                      className="size-4 shrink-0"
                      checked={checked}
                      disabled={!!owner}
                      onChange={(event) => {
                        setIds(
                          event.target.checked ? [...ids, a.id] : ids.filter((id) => id !== a.id),
                        );
                      }}
                    />
                    <span className="min-w-0 wrap-anywhere">
                      <span className="block font-medium">{a.name}</span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-ink-muted">
                        <ChannelMark channel={a.channel} /> · {company(a.companyId)?.tradingName}
                      </span>
                      {owner && <span className="block text-xs">In {owner}</span>}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </form>
      ) : list.isError ? (
        <ErrorState
          title="Clusters could not load"
          body="Try again to see your saved groups."
          action={{ label: 'Try again', onClick: () => void list.refetch() }}
        />
      ) : !list.data ? (
        <LoadingRows rows={3} />
      ) : list.data.length === 0 ? (
        <p className="py-4 text-ink-muted">
          No clusters yet. Choose New cluster to group your first accounts.
        </p>
      ) : (
        <ul aria-label="Saved clusters" className="divide-y divide-divider border-t border-divider">
          {list.data.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 py-3">
              <div className="min-w-0 flex-1 basis-36 wrap-anywhere">
                <p className="font-medium">{c.name}</p>
                <p className="num text-xs text-ink-muted">
                  {counted(c.channel_accounts.length, 'account', 'accounts')}
                </p>
              </div>
              <div className="ml-auto flex gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={`Edit ${c.name}`}
                  onClick={() => {
                    start(c);
                  }}
                >
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  aria-label={`Delete ${c.name}`}
                  onClick={() => {
                    setDeleting(c);
                  }}
                >
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <div className="mt-3">
          <InlineError>{error}</InlineError>
          {stale && (
            <Button className="mt-2" busy={list.isFetching} onClick={() => void reload()}>
              Load the latest
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={!!deleting}
        title="Delete cluster?"
        description={
          <>
            <span className="mb-1 block font-medium text-ink wrap-anywhere">{deleting?.name}</span>
            <span>The accounts and their figures stay; only the group goes.</span>
          </>
        }
        confirmLabel="Delete cluster"
        destructive
        onConfirm={remove}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      />
    </Dialog>
  );
}
