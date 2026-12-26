/**
 * New campaigns that are not finished (AD-2), from the server, so a reload or another person finds
 * them too. One that stopped says where and why, and goes on with Resume.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { ApiProblem } from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatInt, formatWhen } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { adsApi, AdsError, type AdsCampaignDraft, type AdsPage, type AdsProfile } from './api.ts';
import { canEdit, useAdsSearch } from './parts.tsx';
import { DRAFT_PART, draftProblem, resumeFailed } from './rules.ts';

const NONE: AdsPage<AdsCampaignDraft> = {
  items: [],
  page: 1,
  limit: 50,
  total: 0,
  totalCapped: false,
};

export function UnfinishedCampaigns({ profiles }: { profiles: AdsProfile[] }) {
  const { session, persona, companyId } = useAppState();
  const { search, set } = useAdsSearch();
  const qc = useQueryClient();
  const toast = useToast();
  const query = {
    ...(companyId === 'all' ? {} : { company_id: companyId }),
    ...(search.profile ? { profile_id: search.profile } : {}),
  };
  const key = ['ads', 'drafts', persona, query];
  const q = useQuery({
    queryKey: key,
    // A server without this list has nothing to show.
    queryFn: () =>
      adsApi.drafts(query).catch((e: unknown) => {
        if (e instanceof AdsError && e.status === 404) return NONE;
        throw e;
      }),
    enabled: !!session,
    refetchInterval: (s) => (s.state.data?.items.some((d) => d.state === 'making') ? 2_500 : false),
  });
  const items = q.data?.items;

  // One that was being made here and left the list is finished: its campaign belongs in the table.
  const making = useRef<{ of: string; ids: string[] }>({ of: '', ids: [] });
  const of = JSON.stringify(key);
  const open = search.draft;
  useEffect(() => {
    if (!items) return;
    const before = making.current;
    making.current = { of, ids: items.filter((d) => d.state === 'making').map((d) => d.id) };
    if (before.of !== of) return;
    const left = before.ids.filter((id) => !items.some((d) => d.id === id));
    if (left.length === 0) return;
    void qc.invalidateQueries({ queryKey: ['ads', 'campaigns'] });
    for (const id of left)
      if (id !== open)
        void adsApi.draft(id).then(
          (d) => {
            if (d.state === 'done')
              toast({
                title: `“${d.name}” is at Amazon`,
                description: d.switched_on
                  ? 'It is switched on.'
                  : 'It is paused. Switch it on in the list when you want it to start.',
                tone: 'success',
              });
          },
          () => undefined,
        );
  }, [items, of, open, qc, toast]);

  if (q.isError)
    return (
      <Card title="New campaigns that are not finished">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <InlineError>
            This list could not load. A campaign that stopped may be missing.
          </InlineError>
          <Button size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </div>
      </Card>
    );
  if (!items?.length) return null;
  const total = q.data?.total ?? items.length;
  return (
    <Card title="New campaigns that are not finished">
      <ul aria-label="New campaigns that are not done" className="divide-y divide-divider">
        {items.map((d) => (
          <Unfinished
            key={d.id}
            d={d}
            profile={
              profiles.length > 1 ? profiles.find((p) => p.id === d.profile_id)?.name : undefined
            }
            editable={canEdit(profiles, d.profile_id)}
            onResumed={(next) => {
              qc.setQueryData<AdsPage<AdsCampaignDraft>>(
                key,
                (old) =>
                  old && { ...old, items: old.items.map((x) => (x.id === next.id ? next : x)) },
              );
              qc.setQueryData(['ads', 'draft', next.id], next);
            }}
            onStale={() => void q.refetch()}
            onOpen={() => {
              set({ draft: d.id, page: search.page });
            }}
          />
        ))}
      </ul>
      {total > items.length && (
        <p className="num border-t border-divider px-5 py-3 text-xs text-ink-muted">
          The newest {formatInt(items.length)} of {formatInt(total)}.
        </p>
      )}
    </Card>
  );
}

function Unfinished({
  d,
  profile,
  editable,
  onResumed,
  onStale,
  onOpen,
}: {
  d: AdsCampaignDraft;
  profile: string | undefined;
  editable: boolean;
  onResumed: (d: AdsCampaignDraft) => void;
  onStale: () => void;
  onOpen: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const steps = useRef<HTMLSpanElement>(null);
  const stopped = d.state === 'stopped';
  const part = DRAFT_PART[d.step];
  const resume = async () => {
    setBusy(true);
    setFailure(null);
    const r = await adsApi.resumeDraft(d.id).catch(() => undefined);
    setBusy(false);
    if (r?.ok) {
      // Resume goes away now; the keyboard stays in this row.
      steps.current?.querySelector('button')?.focus();
      onResumed(r.body as AdsCampaignDraft);
      return;
    }
    setFailure(resumeFailed((r?.body as ApiProblem | undefined)?.code));
    if (r?.status === 404 || r?.status === 409) onStale();
  };
  return (
    <li className="flex flex-wrap items-start gap-x-6 gap-y-3 px-5 py-3.5">
      <div className="flex min-w-0 flex-1 basis-72 items-start gap-2.5">
        {stopped ? (
          <TriangleAlert className="mt-px size-4 shrink-0 text-danger" aria-hidden />
        ) : (
          <LoaderCircle
            className="mt-px size-4 shrink-0 text-ink-muted motion-safe:animate-spin"
            aria-hidden
          />
        )}
        <div className="min-w-0 text-13">
          <p className="text-sm leading-[18px] font-semibold break-words">{d.name}</p>
          <p role="status" className="mt-1 max-w-[70ch]">
            {stopped ? (
              <>
                <span className="font-medium">Stopped at: {part.toLowerCase()}.</span>{' '}
                {d.problem && draftProblem(d.problem)}
              </>
            ) : (
              `Being made at Amazon, now at: ${part.toLowerCase()}.`
            )}
          </p>
          <p className="num mt-1 text-xs text-ink-muted">
            {[
              profile,
              `Started ${formatWhen(d.created_at)}`,
              stopped && 'What is at Amazon stays paused and spends nothing',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {failure && (
            <div className="mt-2">
              <InlineError>{failure}</InlineError>
            </div>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-[26px] sm:pl-0">
        <span ref={steps} className="-ml-3 sm:ml-0">
          <Button
            size="sm"
            variant="ghost"
            aria-label={`${stopped ? 'See why and go on' : 'See how far it is'}: ${d.name}`}
            onClick={onOpen}
          >
            {stopped ? 'See why and go on' : 'See how far it is'}
          </Button>
        </span>
        {stopped && editable && (
          <Button
            size="sm"
            busy={busy}
            aria-label={`Resume ${d.name}`}
            onClick={() => void resume()}
          >
            Resume
          </Button>
        )}
      </div>
    </li>
  );
}
