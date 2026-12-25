import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { ViewTabs } from '../../kit/table/Toolbar.tsx';
import { formatWhen } from '../../lib/format.ts';
import { adsApi, type AdsChange, type AdsChangeState } from './api.ts';
import { Failed, useAdsSearch } from './parts.tsx';
import { CHANGE_KIND, CHANGE_STATE, PROBLEM, targetText, valueText } from './rules.ts';

/** AD-2: every edit by a person or a rule, and what became of it. */
export function ChangesCard() {
  const { companyId } = useAppState();
  const { search } = useAdsSearch();
  return (
    <Card
      title="Changes made here"
      aside={<span className="text-xs text-ink-muted">By people and by rules, newest first</span>}
    >
      <ChangesList
        query={{
          ...(companyId === 'all' ? {} : { company_id: companyId }),
          ...(search.profile ? { profile_id: search.profile } : {}),
        }}
      />
    </Card>
  );
}

type View = 'all' | AdsChangeState;
const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'failed', label: 'Not done' },
  { id: 'done', label: 'Done' },
];

export function ChangesList({
  query,
}: {
  query: { company_id?: string; profile_id?: string; campaign_id?: string };
}) {
  const { session, persona } = useAppState();
  const { search, set } = useAdsSearch();
  const [view, setView] = useState<View>('all');
  const page = search.page ?? 1;
  const limit = search.size ?? 50;
  const q = { ...query, ...(view === 'all' ? {} : { state: view }), page, limit };
  const list = useQuery({
    queryKey: ['ads', 'changes', persona, q],
    queryFn: () => adsApi.changes(q),
    enabled: !!session,
    placeholderData: keepPreviousData,
    refetchInterval: (s) =>
      s.state.data?.items.some((c) => c.state === 'waiting' || c.state === 'sending')
        ? 2_500
        : false,
  });
  const d = list.data;
  return (
    <>
      <div className="px-5 py-3">
        <ViewTabs
          label="Which changes"
          tabs={VIEWS}
          value={view}
          onChange={(v) => {
            setView(v);
            set({});
          }}
        />
      </div>
      {list.isError ? (
        <Failed what="The changes" retry={() => void list.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-60" />
      ) : d.items.length === 0 ? (
        <EmptyState
          title="No changes here"
          body="A budget, a bid or a switch that you change shows here, with what became of it at Amazon."
        />
      ) : (
        <>
          <SimpleTable
            keyboardScroll
            label="Changes"
            className="border-t border-divider"
            head={[
              { label: 'Change' },
              { label: 'From and to' },
              { label: 'What became of it' },
              { label: 'By' },
              { label: 'When' },
            ]}
          >
            {d.items.map((c) => (
              <ChangeRow key={c.id} c={c} />
            ))}
          </SimpleTable>
          <div className="border-t border-divider px-5 pb-3">
            <Pager
              page={page}
              size={limit}
              total={d.total}
              totalCapped={d.totalCapped}
              noun="changes"
              onPage={(p) => {
                set({ page: p === 1 ? undefined : p });
              }}
              onSize={(size) => {
                set({ size: size === 50 ? undefined : size });
              }}
            />
          </div>
        </>
      )}
    </>
  );
}

function ChangeRow({ c }: { c: AdsChange }) {
  const state = CHANGE_STATE[c.state];
  const label = targetText({ kind: 'auto', text: c.label });
  const where = c.campaign && c.campaign.name !== c.label ? `, in ${c.campaign.name}` : '';
  return (
    <Tr>
      <Td className="max-w-[340px] min-w-52 py-2">
        <Stack value={label} sub={`${CHANGE_KIND[c.kind]}${where}`} />
      </Td>
      <Td className="whitespace-nowrap">
        <FromTo from={c.old_value} to={c.new_value} />
      </Td>
      <Td className="min-w-56 py-2">
        <StatusLabel tone={state.tone}>{state.label}</StatusLabel>
        {c.problem && (
          <span className="mt-0.5 block text-xs text-ink-muted">{PROBLEM[c.problem]}</span>
        )}
      </Td>
      <Td className="whitespace-nowrap">
        <Stack value={c.by.name} {...(c.by.kind === 'rule' ? { sub: 'Rule' } : {})} />
      </Td>
      <Td className="whitespace-nowrap">
        <span className="num">{formatWhen(c.at)}</span>
      </Td>
    </Tr>
  );
}

/** An old and a new value, in words a screen reader can follow too. */
export function FromTo({ from, to }: { from: number | string | null; to: number | string | null }) {
  if (from === null) return <span className="num">{valueText(to)}</span>;
  return (
    <span className="num inline-flex items-center gap-1.5">
      <span className="text-ink-muted">{valueText(from)}</span>
      <ArrowRight className="size-3.5 shrink-0 text-ink-muted" aria-label="to" role="img" />
      <span className="font-medium">{valueText(to)}</span>
    </span>
  );
}
