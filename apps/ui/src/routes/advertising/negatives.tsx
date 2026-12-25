/** The negative keyword finder (AD-4): search terms that cost money and sold nothing. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Ban, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt, formatPence } from '../../lib/format.ts';
import { counted } from '../sales-profit-rules.ts';
import { adsApi, type AdsEdit, type AdsNegativeSuggestion } from './api.ts';
import { useEdits } from './edits.tsx';
import { Failed, Freshness, useAdsSearch } from './parts.tsx';
import { keywordProblem, money } from './rules.ts';

const idOf = (s: AdsNegativeSuggestion) => `${s.campaign.id}|${s.ad_group.id}|${s.term}`;

export function NegativeFinder({
  editable,
  onSettings,
}: {
  editable: boolean;
  onSettings: (() => void) | undefined;
}) {
  const { session, persona, companyId } = useAppState();
  const { search, set } = useAdsSearch();
  const { send, busy } = useEdits();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** A term is an exact negative unless the user makes it a phrase. */
  const [phrase, setPhrase] = useState<ReadonlySet<string>>(new Set());
  const page = search.page ?? 1;
  const limit = search.size ?? 50;
  const q = {
    page,
    limit,
    ...(companyId === 'all' ? {} : { company_id: companyId }),
    ...(search.profile ? { profile_id: search.profile } : {}),
  };
  const list = useQuery({
    queryKey: ['ads', 'suggestions', persona, q],
    queryFn: () => adsApi.suggestions(q),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
  const d = list.data;
  const rows = d?.items ?? [];
  // One term over Amazon's limits would have the whole request refused.
  const fits = rows.filter((s) => keywordProblem(s.term) === null);
  const chosen = fits.filter((s) => picked.has(idOf(s)));
  const wasted = chosen.reduce((n, s) => n + s.metrics.spend_pence, 0);
  const all = fits.length > 0 && chosen.length === fits.length;
  const flip = (from: ReadonlySet<string>, ids: string[], on: boolean) => {
    const next = new Set(from);
    for (const id of ids)
      if (on) next.add(id);
      else next.delete(id);
    return next;
  };
  const add = async () => {
    const edits = chosen.map((s): AdsEdit => ({
      kind: 'negative_add',
      campaign_id: s.campaign.id,
      ad_group_id: s.ad_group.id,
      text: s.term,
      match_type: s.phrase_allowed && phrase.has(idOf(s)) ? 'phrase' : 'exact',
    }));
    if (await send(edits)) setPicked(new Set());
  };
  return (
    <Card
      title="Search terms that sold nothing"
      aside={
        onSettings && (
          <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={onSettings}>
            Change the limits
          </Button>
        )
      }
    >
      {list.isError ? (
        <Failed what="The search terms" retry={() => void list.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-72" />
      ) : (
        <>
          <div className="flex flex-col gap-2 border-b border-divider px-5 py-3 text-13">
            <p className="num">
              Terms that cost at least {formatPence(d.min_spend_pence)} and brought no order from{' '}
              {formatUkDate(d.range.from)} to {formatUkDate(d.range.to)}, the dearest first. Terms
              that are negatives already are left out.
            </p>
            {d.freshness && <Freshness f={d.freshness} range={d.range} />}
          </div>
          {rows.length === 0 ? (
            <EmptyState
              title="Nothing to exclude"
              body="No search term cost that much without an order in these days."
            />
          ) : (
            <>
              {editable && (
                <div className="flex min-h-14 flex-wrap items-center gap-3 px-5 py-2">
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<Ban />}
                    busy={busy}
                    disabled={chosen.length === 0}
                    onClick={() => void add()}
                  >
                    {chosen.length === 0
                      ? 'Add as negatives'
                      : `Add ${counted(chosen.length, 'negative', 'negatives')}`}
                  </Button>
                  <span className="num text-13 text-ink-muted">
                    {chosen.length === 0
                      ? 'Tick the terms your adverts should not show for.'
                      : `They cost ${formatPence(wasted)} without an order.`}
                  </span>
                </div>
              )}
              <SimpleTable
                keyboardScroll
                label="Search terms that sold nothing"
                className="border-t border-divider"
                head={[
                  ...(editable ? [{ label: 'Pick' }] : []),
                  { label: 'Search term' },
                  { label: 'Spend', align: 'right' as const },
                  { label: 'Clicks', align: 'right' as const },
                  { label: 'Cost per click', align: 'right' as const },
                  { label: 'Orders', align: 'right' as const },
                  ...(editable ? [{ label: 'Add as' }] : []),
                ]}
              >
                {rows.map((s) => {
                  const id = idOf(s);
                  const fit = keywordProblem(s.term) === null;
                  return (
                    <Tr key={id}>
                      {editable && (
                        <Td className="w-12">
                          <input
                            type="checkbox"
                            disabled={!fit}
                            className="block size-4"
                            aria-label={`Pick ${s.term} in ${s.campaign.name}`}
                            checked={picked.has(id)}
                            onChange={(e) => {
                              setPicked(flip(picked, [id], e.target.checked));
                            }}
                          />
                        </Td>
                      )}
                      <Td className="min-w-52">
                        <Stack value={s.term} sub={`${s.campaign.name}, ${s.ad_group.name}`} />
                      </Td>
                      <Td align="right" className="font-medium">
                        {formatPence(s.metrics.spend_pence)}
                      </Td>
                      <Td align="right">{formatInt(s.metrics.clicks)}</Td>
                      <Td align="right">{money(s.metrics.cpc_pence)}</Td>
                      <Td align="right">{formatInt(s.metrics.orders)}</Td>
                      {editable && (
                        <Td className="min-w-32">
                          {!fit ? (
                            <span className="text-ink-muted">
                              Too long: Amazon takes 80 characters and 10 words
                            </span>
                          ) : s.phrase_allowed ? (
                            <Select
                              label={`Match for ${s.term} in ${s.campaign.name}`}
                              options={[
                                { value: 'exact', label: 'Exact' },
                                { value: 'phrase', label: 'Phrase' },
                              ]}
                              value={phrase.has(id) ? 'phrase' : 'exact'}
                              onChange={(v) => {
                                setPhrase(flip(phrase, [id], v === 'phrase'));
                              }}
                            />
                          ) : (
                            <span title="Amazon takes a phrase of at most 4 words">Exact only</span>
                          )}
                        </Td>
                      )}
                    </Tr>
                  );
                })}
              </SimpleTable>
              <div className="flex flex-wrap items-center gap-x-6 border-t border-divider px-5 pb-3">
                {editable && (
                  <label className="flex items-center gap-2 pt-2 text-13">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={all}
                      disabled={fits.length === 0}
                      onChange={(e) => {
                        setPicked(flip(picked, fits.map(idOf), e.target.checked));
                      }}
                    />
                    Pick every row of this page
                  </label>
                )}
                <div className="min-w-0 flex-1 basis-80">
                  <Pager
                    page={page}
                    size={limit}
                    total={d.total}
                    totalCapped={d.totalCapped}
                    noun="terms"
                    onPage={(p) => {
                      set({ page: p === 1 ? undefined : p });
                    }}
                    onSize={(size) => {
                      set({ size: size === 50 ? undefined : size });
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </>
      )}
    </Card>
  );
}
