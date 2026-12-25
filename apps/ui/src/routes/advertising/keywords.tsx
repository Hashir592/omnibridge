/** Adding keywords and negatives (AD-2), and the list of negatives. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Ban, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input, TextArea } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { SearchBox } from '../../kit/table/Toolbar.tsx';
import { formatInt, formatPence } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { useSearchDraft } from '../finance/parts.tsx';
import { adsApi, type AdsEdit, type AdsMatchType, type AdsSearchTermRow } from './api.ts';
import { useEdits } from './edits.tsx';
import { Failed, StateLabel, useAdsSearch } from './parts.tsx';
import { amount, keywordLines, keywordProblem, LIMITS, MATCH, rangeQuery } from './rules.ts';

const WHOLE = 'whole';

/** Keywords or negatives, one a line, into an ad group (a negative also into the whole campaign). */
export function AddKeywords({
  campaign,
  kind,
}: {
  campaign: { id: string; name: string };
  kind: 'keyword' | 'negative';
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        icon={kind === 'keyword' ? <Plus /> : <Ban />}
        onClick={() => {
          setOpen(true);
        }}
      >
        {kind === 'keyword' ? 'Add keywords' : 'Add negatives'}
      </Button>
      {open && (
        <AddDialog
          campaign={campaign}
          kind={kind}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

/** One search term as a negative or, for a term that sells, as a keyword. */
export function AddTermButton({ row }: { row: AdsSearchTermRow }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon={<Ban />}
        aria-label={`Add ${row.term} as a negative`}
        onClick={() => {
          setOpen(true);
        }}
      >
        Add as negative
      </Button>
      {open && (
        <AddDialog
          campaign={row.campaign}
          kind="negative"
          term={row.term}
          {...(row.ad_group ? { group: row.ad_group.id } : {})}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function AddDialog({
  campaign,
  kind,
  term,
  group: at,
  onClose,
}: {
  campaign: { id: string; name: string };
  kind: 'keyword' | 'negative';
  term?: string;
  group?: string;
  onClose: () => void;
}) {
  const { send, busy } = useEdits();
  const negative = kind === 'negative';
  const groups = useQuery({
    queryKey: ['ads', 'ad-groups', 'pick', campaign.id],
    queryFn: () =>
      adsApi.adGroups({
        ...rangeQuery({}, undefined),
        campaign_id: campaign.id,
        sort: 'name',
        order: 'asc',
        page: 1,
        limit: 100,
      }),
  });
  const list = groups.data?.items ?? [];
  const [chosen, setChosen] = useState<string | null>(at ?? (negative ? WHOLE : null));
  const group = chosen ?? list[0]?.id ?? null;
  const [match, setMatch] = useState<AdsMatchType>('exact');
  const [typed, setTyped] = useState(term ?? '');
  const [bid, setBid] = useState('');
  const [error, setError] = useState<string | null>(null);
  const lines = keywordLines(typed);
  const standard = list.find((g) => g.id === group)?.default_bid_pence ?? null;

  const save = async () => {
    const bad = lines
      .map((l) => keywordProblem(l, negative && match === 'phrase'))
      .find((p) => p !== null);
    const pence = bid.trim() === '' ? standard : (amount(bid, LIMITS.bid).pence ?? null);
    if (lines.length === 0) {
      setError('Enter at least one keyword.');
      return;
    }
    if (lines.length > 500) {
      setError('Add at most 500 at a time.');
      return;
    }
    if (bad) {
      setError(bad);
      return;
    }
    if (group === null || (!negative && pence === null)) {
      setError(
        group === null ? 'Choose an ad group.' : 'Enter a bid in pounds, from £0.02 to £1,000.00.',
      );
      return;
    }
    const edits = lines.map((text): AdsEdit =>
      negative
        ? {
            kind: 'negative_add',
            campaign_id: campaign.id,
            ad_group_id: group === WHOLE ? null : group,
            text,
            match_type: match === 'phrase' ? 'phrase' : 'exact',
          }
        : {
            kind: 'keyword_add',
            ad_group_id: group,
            text,
            match_type: match,
            bid_pence: pence ?? 0,
          },
    );
    if (await send(edits)) onClose();
  };

  return (
    <Dialog
      open
      title={negative ? 'Add negatives' : 'Add keywords'}
      description={
        negative
          ? `Adverts of “${campaign.name}” are no longer shown for these.`
          : `Into “${campaign.name}”.`
      }
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {lines.length > 1 ? `Add ${formatInt(lines.length)}` : 'Add'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label={negative ? 'Negatives, one a line' : 'Keywords, one a line'}
          hint="At most 80 characters and 10 words each."
        >
          <TextArea
            rows={term ? 2 : 5}
            value={typed}
            onChange={(v) => {
              setTyped(v);
              setError(null);
            }}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Match"
            hint={
              match === 'exact'
                ? 'Only this search.'
                : match === 'phrase'
                  ? 'Searches with these words in this order.'
                  : 'Searches Amazon finds close to it.'
            }
          >
            <Select
              label="Match"
              options={(negative
                ? (['exact', 'phrase'] as const)
                : (['exact', 'phrase', 'broad'] as const)
              ).map((m) => ({ value: m, label: MATCH[m] }))}
              value={match}
              onChange={(v) => {
                setMatch((v ?? 'exact') as AdsMatchType);
              }}
            />
          </Field>
          <Field label={negative ? 'Where' : 'Ad group'}>
            <Select
              label={negative ? 'Where' : 'Ad group'}
              options={[
                ...(negative ? [{ value: WHOLE, label: 'The whole campaign' }] : []),
                ...list.map((g) => ({ value: g.id, label: g.name })),
              ]}
              value={group}
              onChange={setChosen}
            />
          </Field>
          {!negative && (
            <Field
              label="Bid in pounds"
              hint={
                standard === null ? undefined : `Empty: ${formatPence(standard)}, the default bid`
              }
            >
              <Input inputMode="decimal" value={bid} onChange={setBid} />
            </Field>
          )}
        </div>
        {error && <InlineError>{error}</InlineError>}
      </div>
    </Dialog>
  );
}

/** What a campaign's adverts are not shown for. A negative has no figures. */
export function NegativesList({ campaign, toolbar }: { campaign: string; toolbar?: ReactNode }) {
  const { session, persona } = useAppState();
  const { search, set } = useAdsSearch();
  const page = search.page ?? 1;
  const limit = search.size ?? 50;
  const q = { campaign_id: campaign, page, limit, ...(search.q ? { q: search.q } : {}) };
  const [draft, setDraft] = useSearchDraft(search.q, (v) => {
    set({ q: v });
  });
  const list = useQuery({
    queryKey: ['ads', 'negatives', persona, q],
    queryFn: () => adsApi.negatives(q),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
  const d = list.data;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-5 py-3">
        <SearchBox
          label="Search negatives"
          placeholder="Search negatives"
          value={draft}
          maxLength={100}
          onChange={setDraft}
        />
        {toolbar}
      </div>
      {list.isError ? (
        <Failed what="The negatives" retry={() => void list.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-48" />
      ) : d.items.length === 0 ? (
        <EmptyState
          title={search.q ? 'Nothing matches your search' : 'No negatives yet'}
          body="The negative finder lists search terms that cost money and sold nothing."
        />
      ) : (
        <>
          <SimpleTable
            keyboardScroll
            label="Negatives"
            head={[
              { label: 'Negative' },
              { label: 'Match' },
              { label: 'Where' },
              { label: 'State' },
            ]}
          >
            {d.items.map((n) => (
              <Tr key={n.id} className="h-12">
                <Td className="font-medium">{n.text}</Td>
                <Td>{n.match_type ? MATCH[n.match_type] : 'Product'}</Td>
                <Td>{n.ad_group?.name ?? 'The whole campaign'}</Td>
                <Td>
                  <StateLabel state={n.state} />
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
              noun="negatives"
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
