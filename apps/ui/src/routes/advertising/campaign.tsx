import { useQuery } from '@tanstack/react-query';
import { ChevronLeft } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Card } from '../../components/Card.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Tabs } from '../../kit/Tabs.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt, formatWhen } from '../../lib/format.ts';
import { AdsError, adsApi, type AdsCampaign } from './api.ts';
import { ChangesList } from './changes.tsx';
import { MoneyDialog, type MoneyEdit } from './edits.tsx';
import { AdsFigures } from './figures.tsx';
import { AddKeywords, AddTermButton, NegativesList } from './keywords.tsx';
import { canEdit, EditMark, Failed, useAdsSearch, useProfiles, whileWaiting } from './parts.tsx';
import { BID_STRATEGY, PRODUCT, type Part, type rangeQuery } from './rules.ts';
import {
  AdGroupsList,
  BudgetCell,
  ProductsList,
  StateSwitch,
  TargetsList,
  TermsList,
} from './tables.tsx';

/** One campaign: its settings, its figures, and what is inside it (AD-1). */
export function CampaignView({ id, range }: { id: string; range: ReturnType<typeof rangeQuery> }) {
  const { persona } = useAppState();
  const { search, set } = useAdsSearch();
  const profiles = useProfiles().data;
  const [money, setMoney] = useState<MoneyEdit | null>(null);
  const campaign = useQuery({
    queryKey: ['ads', 'campaign', persona, id],
    queryFn: () => adsApi.campaign(id),
    retry: (n, e) => !(e instanceof AdsError && e.status === 404) && n < 2,
    refetchInterval: (q) => whileWaiting(q.state.data ? [q.state.data] : []),
  });
  const back = () => {
    set(
      { campaign: undefined, part: undefined, q: undefined, sort: undefined, order: undefined },
      true,
    );
  };
  const c = campaign.data;
  const link = (
    <button
      type="button"
      onClick={back}
      className="inline-flex w-fit items-center gap-1 text-13 font-medium text-ink-muted hover:text-ink"
    >
      <ChevronLeft className="size-4" aria-hidden />
      All campaigns
    </button>
  );
  if (campaign.isError)
    return (
      <>
        {link}
        <Card>
          {campaign.error instanceof AdsError && campaign.error.status === 404 ? (
            <EmptyState
              title="This campaign is not here"
              body="It is gone, or it belongs to a company you cannot see."
              action={{ label: 'All campaigns', onClick: back }}
            />
          ) : (
            <Failed what="The campaign" retry={() => void campaign.refetch()} />
          )}
        </Card>
      </>
    );
  if (!c) return <div aria-busy className="h-96" />;
  const may = canEdit(profiles, c.profile_id) && c.state !== 'archived';
  // Amazon lets Sponsored Brands and Display change only state and budget here (AD-2).
  const sp = c.ad_product === 'sponsored_products';
  const parts: Array<{ value: Part; label: string }> = [
    { value: 'ad-groups', label: 'Ad groups' },
    { value: 'targets', label: 'Keywords and targets' },
    { value: 'terms', label: 'Search terms' },
    { value: 'products', label: 'Products' },
    { value: 'negatives', label: 'Negatives' },
    { value: 'changes', label: 'Changes' },
  ];
  const part = search.part ?? 'ad-groups';
  // The campaign alone says whose figures these are.
  const { from, to, compare } = range;
  const ready = { from, to, compare };
  return (
    <>
      {link}
      <Card>
        <div className="flex flex-wrap items-start gap-x-10 gap-y-4 px-5 py-4">
          <div className="min-w-0 basis-full">
            <h2 className="text-base font-semibold break-words">{c.name}</h2>
            <p className="mt-0.5 text-13 text-ink-muted">
              {PRODUCT[c.ad_product]}
              {c.targeting && `, ${c.targeting === 'auto' ? 'automatic' : 'manual'} targeting`}
            </p>
            <EditMark
              row={c}
              onWhy={() => {
                set({ part: 'changes' });
              }}
            />
          </div>
          <Fact label="State">
            <StateSwitch
              name={c.name}
              row={c}
              may={may}
              edit={(from_state, state) => ({
                kind: 'campaign_state',
                campaign_id: c.id,
                from_state,
                state,
              })}
            />
          </Fact>
          <Fact label="Budget">
            <BudgetCell c={c} may={may} onEdit={setMoney} />
          </Fact>
          {c.bid_strategy && <Fact label="Bidding">{BID_STRATEGY[c.bid_strategy]}</Fact>}
          <Fact label="Ran">
            <span className="num">
              {c.start_date ? `From ${formatUkDate(c.start_date)}` : 'Start not known'}
              {c.end_date && ` to ${formatUkDate(c.end_date)}`}
            </span>
          </Fact>
          <Fact label="Ad groups">
            <span className="num">{formatInt(c.ad_groups)}</span>
          </Fact>
        </div>
        <Notes c={c} may={may} />
      </Card>
      <AdsFigures query={{ ...ready, campaign_id: c.id }} title="What this campaign did" />
      <Card>
        <div className="overflow-x-auto px-5 pt-2">
          <div className="min-w-max">
            <Tabs<Part>
              label="Inside this campaign"
              value={part}
              items={parts.map((p) => ({ ...p, content: null }))}
              onChange={(p) => {
                set({
                  part: p === 'ad-groups' ? undefined : p,
                  q: undefined,
                  sort: undefined,
                  order: undefined,
                });
              }}
            />
          </div>
        </div>
        <div className="border-t border-divider">
          {part === 'ad-groups' ? (
            <AdGroupsList range={ready} campaign={c.id} may={may && sp} />
          ) : part === 'targets' ? (
            <TargetsList
              range={ready}
              campaign={c.id}
              may={may && sp}
              toolbar={
                may && c.targeting === 'manual' && <AddKeywords campaign={c} kind="keyword" />
              }
            />
          ) : part === 'terms' ? (
            <TermsList
              range={ready}
              campaign={c.id}
              {...(may && sp ? { action: (t) => <AddTermButton row={t} /> } : {})}
            />
          ) : part === 'products' ? (
            <ProductsList range={ready} campaign={c.id} />
          ) : part === 'negatives' ? (
            <NegativesList
              campaign={c.id}
              toolbar={may && sp && <AddKeywords campaign={c} kind="negative" />}
            />
          ) : (
            <ChangesList query={{ campaign_id: c.id }} />
          )}
        </div>
      </Card>
      {money && (
        <MoneyDialog
          m={money}
          onClose={() => {
            setMoney(null);
          }}
        />
      )}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 text-13">
      <span className="text-xs text-ink-muted">{label}</span>
      <span className="flex min-h-7 items-center">{children}</span>
    </div>
  );
}

/** What the user has to know beside the settings of a campaign. */
function Notes({ c, may }: { c: AdsCampaign; may: boolean }) {
  const notes = [
    `Settings read from Amazon ${formatWhen(c.read_at)}.`,
    c.budget?.period === 'daily' && 'Amazon can spend up to twice the daily budget on one day.',
    !may &&
      c.state !== 'archived' &&
      'This Ads profile can only be read, so nothing can be changed.',
    c.state === 'archived' && 'Archived at Amazon: it cannot be changed or switched on again.',
    may &&
      c.ad_product !== 'sponsored_products' &&
      `For ${PRODUCT[c.ad_product]}, OmniBridge changes only the budget and on or paused.`,
  ].filter((n) => n !== false);
  return (
    <p className="num border-t border-divider px-5 py-3 text-xs text-ink-muted">
      {notes.join(' ')}
    </p>
  );
}
