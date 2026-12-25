/** The rules and their run log (AD-3). Everybody with the tab reads them; only admins change them. */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, FlaskConical, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { ApiProblem, ApiReply } from '../../auth/api.ts';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button, IconButton } from '../../kit/Button.tsx';
import { ConfirmDialog } from '../../kit/Dialog.tsx';
import { Switch } from '../../kit/Switch.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { formatDateTime, formatWhen } from '../../lib/format.ts';
import { adsApi, type AdsProfile, type AdsRule, type AdsRuleRun } from './api.ts';
import { useCampaignNames } from './campaign-picker.tsx';
import { Failed, useAdsSearch } from './parts.tsx';
import { RuleDialog } from './rule-form.tsx';
import { RunDialog } from './rule-run.tsx';
import { ruleLimits, ruleSentence, runText, switchBlocked } from './rules.ts';

export function RulesSection({ isAdmin, profiles }: { isAdmin: boolean; profiles: AdsProfile[] }) {
  const { session, persona, companyId } = useAppState();
  const { search, set } = useAdsSearch();
  const query = {
    ...(companyId === 'all' ? {} : { company_id: companyId }),
    ...(search.profile ? { profile_id: search.profile } : {}),
  };
  const rules = useQuery({
    queryKey: ['ads', 'rules', persona, query],
    queryFn: () => adsApi.rules(query),
    enabled: !!session,
  });
  const [form, setForm] = useState<{ rule?: AdsRule } | null>(null);
  const editable = profiles.filter((p) => p.can_edit);
  const all = rules.data;
  const mayMake = isAdmin && editable.length > 0;
  return (
    <>
      <Card
        title="Rules"
        aside={
          mayMake && (
            <Button
              size="sm"
              variant="primary"
              icon={<Plus />}
              onClick={() => {
                setForm({});
              }}
            >
              New rule
            </Button>
          )
        }
      >
        {rules.isError ? (
          <Failed what="The rules" retry={() => void rules.refetch()} />
        ) : !all ? (
          <div aria-busy className="h-60" />
        ) : all.length === 0 ? (
          <EmptyState
            title="No rules yet"
            body={
              mayMake
                ? 'A rule can lower the bid of a dear keyword, pause one that sells nothing, or set a budget for the weekend. It starts switched off.'
                : 'An admin can make rules that change bids and budgets by themselves.'
            }
          />
        ) : (
          <>
            <p className="px-5 pt-3 text-xs text-ink-muted">
              When two rules want the same item, a pause wins, then the rule higher in the list.
            </p>
            {profiles
              .filter((p) => all.some((r) => r.profile_id === p.id))
              .map((p) => (
                <ProfileRules
                  key={p.id}
                  title={profiles.length > 1 ? p.name : null}
                  profile={p}
                  rules={all.filter((r) => r.profile_id === p.id)}
                  isAdmin={isAdmin}
                  onEdit={(rule) => {
                    setForm({ rule });
                  }}
                  onRun={(run) => {
                    set({ run });
                  }}
                />
              ))}
          </>
        )}
      </Card>
      <RunLog
        query={query}
        onOpen={(run) => {
          set({ run, page: search.page });
        }}
      />
      {form && (
        <RuleDialog
          rule={form.rule}
          profiles={editable}
          onClose={() => {
            setForm(null);
          }}
        />
      )}
      {search.run && (
        <RunDialog
          id={search.run}
          rules={all ?? []}
          isAdmin={isAdmin}
          onClose={() => {
            set({ run: undefined, page: search.page });
          }}
        />
      )}
    </>
  );
}

/** Changes a rule on the server, and says so when it did not work. */
export function useRuleAction() {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async <T,>(call: Promise<ApiReply<T>>, failed: string): Promise<T | undefined> => {
    setBusy(true);
    const r = await call.catch(() => undefined);
    setBusy(false);
    void qc.invalidateQueries({ queryKey: ['ads', 'rules'] });
    if (r?.ok) return r.body as T;
    const code = (r?.body as ApiProblem | undefined)?.code;
    toast({
      title: failed,
      description:
        code === 'version_conflict' || code === 'conflict'
          ? 'Somebody else changed the rules. Look at them again and repeat it.'
          : code === 'dry_run_needed'
            ? 'This version of the rule needs a dry run first.'
            : 'Try again in a few minutes.',
      tone: 'error',
    });
    return undefined;
  };
  return { busy, run };
}

function ProfileRules({
  title,
  profile,
  rules,
  isAdmin,
  onEdit,
  onRun,
}: {
  title: string | null;
  profile: AdsProfile;
  rules: AdsRule[];
  isAdmin: boolean;
  onEdit: (r: AdsRule) => void;
  onRun: (id: string) => void;
}) {
  const names = useCampaignNames(profile.id).data?.items ?? [];
  const { busy, run } = useRuleAction();
  const [deleting, setDeleting] = useState<AdsRule | null>(null);
  const move = (at: number, by: -1 | 1) => {
    const ids = rules.map((r) => r.id);
    const [id] = ids.splice(at, 1);
    if (id === undefined) return;
    ids.splice(at + by, 0, id);
    void run(adsApi.orderRules(profile.id, ids), 'The order could not be changed');
  };
  return (
    <section aria-label={title ? `Rules of ${title}` : 'Rules'}>
      {title && <h3 className="px-5 pt-3 text-13 font-semibold">{title}</h3>}
      <ol className="divide-y divide-divider">
        {rules.map((r, i) => {
          const blocked = switchBlocked(r, isAdmin);
          const chosen = names.filter((c) => r.campaign_ids?.includes(c.id)).map((c) => c.name);
          const limits = ruleLimits(r);
          return (
            <li key={r.id} className="flex flex-wrap items-start gap-x-6 gap-y-3 px-5 py-4">
              <div className="min-w-0 flex-1 basis-72">
                <p className="text-sm font-semibold">
                  <span className="num mr-2 text-ink-muted">{r.position}</span>
                  {r.name}
                </p>
                <p className="num mt-1 max-w-[70ch] text-13">
                  {ruleSentence(r, chosen.length === r.campaign_ids?.length ? chosen : [])}
                </p>
                {limits && <p className="num mt-1 text-xs text-ink-muted">{limits}</p>}
                <p className="num mt-1.5 text-xs text-ink-muted">
                  {[
                    r.last_run && `Last run ${formatDateTime(r.last_run.at)}`,
                    r.next_run_at && `Next run ${formatDateTime(r.next_run_at)}`,
                    r.dry_run && `Dry run ${formatDateTime(r.dry_run.at)}`,
                  ]
                    .filter(Boolean)
                    .join('. ') || 'It never ran.'}
                </p>
              </div>
              <div className="flex flex-col gap-2 sm:items-end">
                <span className="flex items-center gap-2 text-13 font-medium">
                  {r.on ? 'On' : 'Off'}
                  <Switch
                    label={`${r.name} is on`}
                    checked={r.on}
                    disabled={busy || blocked !== null}
                    onChange={(on) =>
                      void run(
                        adsApi.switchRule(r.id, on, r.version),
                        `The rule could not be switched ${on ? 'on' : 'off'}`,
                      )
                    }
                  />
                </span>
                {blocked && isAdmin && (
                  <span className="max-w-64 text-xs text-ink-muted sm:text-right">{blocked}</span>
                )}
                <span className="flex flex-wrap items-center gap-1">
                  {isAdmin && (
                    <>
                      <Button
                        size="sm"
                        icon={<FlaskConical />}
                        disabled={busy}
                        aria-label={`Dry run of ${r.name}`}
                        onClick={() => {
                          void run(
                            adsApi.dryRun(r.id, r.version),
                            'The dry run could not start',
                          ).then((x) => {
                            if (x) onRun(x.id);
                          });
                        }}
                      >
                        Dry run
                      </Button>
                      <IconButton
                        label={`Change ${r.name}`}
                        icon={<Pencil />}
                        onClick={() => {
                          onEdit(r);
                        }}
                      />
                      {rules.length > 1 && (
                        <>
                          <IconButton
                            label={`Move ${r.name} up`}
                            icon={<ArrowUp />}
                            disabled={busy || i === 0}
                            onClick={() => {
                              move(i, -1);
                            }}
                          />
                          <IconButton
                            label={`Move ${r.name} down`}
                            icon={<ArrowDown />}
                            disabled={busy || i === rules.length - 1}
                            onClick={() => {
                              move(i, 1);
                            }}
                          />
                        </>
                      )}
                      <IconButton
                        label={`Delete ${r.name}`}
                        icon={<Trash2 />}
                        onClick={() => {
                          setDeleting(r);
                        }}
                      />
                    </>
                  )}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
      {deleting && (
        <ConfirmDialog
          open
          destructive
          title={`Delete “${deleting.name}”?`}
          description={`It stops at once and cannot be brought back.${deleting.schedule.kind === 'budget_days' ? ' The usual budget comes back.' : ''} Its run log stays.`}
          confirmLabel="Delete rule"
          onOpenChange={(o) => {
            if (!o) setDeleting(null);
          }}
          onConfirm={() =>
            void run(adsApi.deleteRule(deleting.id), 'The rule could not be deleted')
          }
        />
      )}
    </section>
  );
}

const runTone = (r: AdsRuleRun) =>
  r.state === 'stopped' ? 'danger' : r.state === 'running' || r.dry ? 'neutral' : 'success';

function RunLog({
  query,
  onOpen,
}: {
  query: { company_id?: string; profile_id?: string };
  onOpen: (id: string) => void;
}) {
  const { session, persona } = useAppState();
  const { search, set } = useAdsSearch();
  const page = search.page ?? 1;
  const limit = search.size ?? 20;
  const q = { ...query, page, limit };
  const runs = useQuery({
    queryKey: ['ads', 'rules', 'runs', persona, q],
    queryFn: () => adsApi.runs(q),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
  const d = runs.data;
  return (
    <Card title="Run log">
      {runs.isError ? (
        <Failed what="The run log" retry={() => void runs.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-40" />
      ) : d.items.length === 0 ? (
        <EmptyState
          title="Nothing ran yet"
          body="Every run and dry run shows here, newest first."
        />
      ) : (
        <>
          <SimpleTable
            label="Run log"
            head={[{ label: 'Rule' }, { label: 'Result' }, { label: 'When' }, { label: 'Items' }]}
          >
            {d.items.map((r) => (
              <Tr key={r.id}>
                <Td className="min-w-44">
                  <Stack value={r.rule_name} sub={r.dry ? 'Dry run' : 'Run'} />
                </Td>
                <Td className="min-w-64 py-2">
                  <span className="[&_.truncate]:whitespace-normal">
                    <StatusLabel tone={runTone(r)}>{runText(r)}</StatusLabel>
                  </span>
                </Td>
                <Td className="whitespace-nowrap">
                  <span className="num">{formatWhen(r.started_at)}</span>
                </Td>
                <Td>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`See the run of ${r.rule_name}, ${formatWhen(r.started_at)}`}
                    onClick={() => {
                      onOpen(r.id);
                    }}
                  >
                    See run
                  </Button>
                </Td>
              </Tr>
            ))}
          </SimpleTable>
          <div className="border-t border-divider px-5 pb-3">
            <Pager
              page={page}
              size={limit}
              total={d.total}
              totalCapped={d.totalCapped}
              noun="runs"
              onPage={(p) => {
                set({ page: p === 1 ? undefined : p });
              }}
              onSize={(size) => {
                set({ size });
              }}
            />
          </div>
        </>
      )}
    </Card>
  );
}
