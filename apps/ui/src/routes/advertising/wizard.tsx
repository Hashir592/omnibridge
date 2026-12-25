/** AD-2: a new Sponsored Products campaign, step by step. Amazon gets it paused, part by part. */
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CircleDashed, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ApiProblem } from '../../auth/api.ts';
import { DetailRow } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input, TextArea } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { SearchBox } from '../../kit/table/Toolbar.tsx';
import { cn } from '../../lib/cn.ts';
import { formatUkDate, todayLondon } from '../../lib/dates.ts';
import { formatInt, formatPence } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { useSettled } from '../finance/parts.tsx';
import { counted } from '../sales-profit-rules.ts';
import {
  adsApi,
  type AdsCampaignDraft,
  type AdsListing,
  type AdsMatchType,
  type AdsProfile,
} from './api.ts';
import { Failed, useAdsSearch } from './parts.tsx';
import { BID_STRATEGY, MATCH, PROBLEM } from './rules.ts';
import {
  campaignBody,
  emptyCampaign,
  stepErrors,
  STEPS,
  type CampaignForm,
  type Step,
} from './wizard-body.ts';

export function CampaignWizard({
  profiles,
  draftId,
  onDraft,
  onClose,
}: {
  profiles: AdsProfile[];
  draftId: string | undefined;
  onDraft: (id: string) => void;
  onClose: () => void;
}) {
  if (draftId) return <Progress id={draftId} onClose={onClose} />;
  return <Form profiles={profiles} onDraft={onDraft} onClose={onClose} />;
}

function Form({
  profiles,
  onDraft,
  onClose,
}: {
  profiles: AdsProfile[];
  onDraft: (id: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [f, setForm] = useState<CampaignForm>(() =>
    emptyCampaign(profiles[0]?.id ?? '', todayLondon()),
  );
  const [at, setAt] = useState(0);
  const [tried, setTried] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const step = STEPS[at] ?? 'campaign';
  const errors = stepErrors(f, step, todayLondon());
  const shown = tried ? errors : {};
  const put = (patch: Partial<CampaignForm>) => {
    setForm((old) => ({ ...old, ...patch }));
    setFailure(null);
  };
  const next = async () => {
    setTried(true);
    if (Object.keys(errors).length > 0) return;
    setTried(false);
    if (step !== 'check') {
      setAt(at + 1);
      return;
    }
    setBusy(true);
    const r = await adsApi.createCampaign(campaignBody(f)).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setFailure(
        (r?.body as ApiProblem | undefined)?.code === 'edit_refused'
          ? 'This Ads profile can only be read, so no campaign can be made in it.'
          : !r || r.status >= 500
            ? 'No clear answer came, so the campaign may have been made. Look for it in the list before you try again.'
            : r.status === 400
              ? 'Amazon’s limits do not allow one of these values. Go back and look at the budget, the bids and the keywords.'
              : 'Nothing was made. Try again in a few minutes.',
      );
      return;
    }
    const d = r.body as AdsCampaignDraft;
    qc.setQueryData(['ads', 'draft', d.id], d);
    onDraft(d.id);
  };
  return (
    <Dialog
      open
      size="lg"
      title="New Sponsored Products campaign"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button
            onClick={() => {
              if (at === 0) onClose();
              else {
                setAt(at - 1);
                setTried(false);
              }
            }}
          >
            {at === 0 ? 'Cancel' : 'Back'}
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void next()}>
            {step === 'check' ? 'Make the campaign' : 'Continue'}
          </Button>
        </>
      }
    >
      <ol className="mb-5 flex flex-wrap gap-x-5 gap-y-1 border-b border-divider pb-3">
        {STEPS.map((s, i) => (
          <li
            key={s}
            aria-current={i === at ? 'step' : undefined}
            className={cn(
              'num flex items-center gap-1.5',
              i === at ? 'font-semibold' : 'text-ink-muted',
            )}
          >
            {i < at ? (
              <Check className="size-4 text-success" aria-label="Done:" />
            ) : (
              `${String(i + 1)}.`
            )}{' '}
            {STEP[s]}
          </li>
        ))}
      </ol>
      {step === 'campaign' && <CampaignStep {...{ f, put, shown, profiles }} />}
      {step === 'products' && <ProductsStep {...{ f, put, shown }} />}
      {step === 'keywords' && <KeywordsStep {...{ f, put, shown }} />}
      {step === 'check' && <CheckStep {...{ f, put, profiles }} />}
      {failure && (
        <div className="mt-4">
          <InlineError>{failure}</InlineError>
        </div>
      )}
    </Dialog>
  );
}

const STEP: Record<Step, string> = {
  campaign: 'Campaign',
  products: 'Products',
  keywords: 'Bids and keywords',
  check: 'Check',
};

interface StepProps {
  f: CampaignForm;
  put: (patch: Partial<CampaignForm>) => void;
  shown: Partial<Record<keyof CampaignForm, string>>;
}

function CampaignStep({ f, put, shown, profiles }: StepProps & { profiles: AdsProfile[] }) {
  return (
    <div className="flex flex-col gap-4">
      {profiles.length > 1 && (
        <Field label="Ads profile">
          <Select
            label="Ads profile"
            options={profiles.map((p) => ({ value: p.id, label: p.name }))}
            value={f.profile}
            onChange={(v) => {
              put({ profile: v ?? '', listings: [] });
            }}
          />
        </Field>
      )}
      <Field label="Name" error={shown.name}>
        <Input
          value={f.name}
          maxLength={110}
          onChange={(name) => {
            put({ name });
          }}
        />
      </Field>
      <fieldset>
        <legend className="mb-1.5 font-medium">Targeting</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              [
                'auto',
                'Automatic',
                'Amazon picks the searches from your listing. Good for finding words that sell.',
              ],
              ['manual', 'Manual', 'You choose the keywords and what each click may cost.'],
            ] as const
          ).map(([value, label, text]) => (
            <label
              key={value}
              className={cn(
                'flex items-start gap-2.5 rounded-card border p-3',
                f.targeting === value ? 'border-brand-600' : 'border-border hover:bg-hover',
              )}
            >
              <input
                type="radio"
                name="targeting"
                className="mt-0.5 size-4"
                checked={f.targeting === value}
                onChange={() => {
                  put({ targeting: value });
                }}
              />
              <span>
                <span className="block font-medium">{label}</span>
                <span className="block text-xs text-ink-muted">{text}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Daily budget in pounds"
          error={shown.budget}
          hint="Amazon can spend up to twice this on one day."
        >
          <Input
            inputMode="decimal"
            value={f.budget}
            onChange={(budget) => {
              put({ budget });
            }}
          />
        </Field>
        <Field label="First day" error={shown.start}>
          <DatePicker
            value={f.start}
            min={todayLondon()}
            onChange={(v) => {
              if (v !== null) put({ start: v });
            }}
          />
        </Field>
        <Field label="Bidding" hint="Down only: Amazon lowers a bid when a sale is unlikely.">
          <Select
            label="Bidding"
            options={(['down_only', 'up_and_down', 'fixed'] as const).map((value) => ({
              value,
              label: BID_STRATEGY[value] ?? value,
            }))}
            value={f.strategy}
            onChange={(v) => {
              put({ strategy: (v ?? 'down_only') as CampaignForm['strategy'] });
            }}
          />
        </Field>
      </div>
    </div>
  );
}

function ProductsStep({ f, put, shown }: StepProps) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const q = useSettled(search.trim());
  useEffect(() => {
    setPage(1);
  }, [q]);
  const list = useQuery({
    queryKey: ['ads', 'listings', f.profile, q, page],
    queryFn: () => adsApi.listings({ profile_id: f.profile, page, limit: 20, ...(q ? { q } : {}) }),
    placeholderData: keepPreviousData,
  });
  const d = list.data;
  const name = (l: AdsListing) => l.title ?? l.seller_sku;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SearchBox
          label="Search your Amazon listings"
          placeholder="Title or SKU"
          value={search}
          onChange={setSearch}
        />
        <span className="num text-ink-muted">
          {counted(f.listings.length, 'product', 'products')} chosen, at most 100
        </span>
      </div>
      {list.isError ? (
        <Failed what="Your listings" retry={() => void list.refetch()} />
      ) : (
        <ul className="h-72 divide-y divide-divider overflow-y-auto border-y border-divider">
          {d?.items.map((l) => (
            <li key={l.listing_id}>
              <label className="flex min-h-12 items-center gap-3 py-1.5 pr-2 hover:bg-hover">
                <input
                  type="checkbox"
                  className="size-4 shrink-0"
                  checked={f.listings.some((x) => x.id === l.listing_id)}
                  onChange={(e) => {
                    put({
                      listings: e.target.checked
                        ? [...f.listings, { id: l.listing_id, name: name(l) }]
                        : f.listings.filter((x) => x.id !== l.listing_id),
                    });
                  }}
                />
                <span className="min-w-0">
                  <span className="block truncate">{name(l)}</span>
                  <span className="block text-xs text-ink-muted">
                    {l.seller_sku}
                    {l.asin && `, ${l.asin}`}
                  </span>
                </span>
              </label>
            </li>
          ))}
          {d?.items.length === 0 && (
            <li className="py-6 text-center text-ink-muted">
              No live Amazon listing of this account matches.
            </li>
          )}
        </ul>
      )}
      {d && d.total > d.limit && (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            disabled={page === 1}
            onClick={() => {
              setPage(page - 1);
            }}
          >
            Previous
          </Button>
          <Button
            size="sm"
            disabled={page * d.limit >= d.total}
            onClick={() => {
              setPage(page + 1);
            }}
          >
            Next
          </Button>
          <span className="num text-ink-muted">
            {formatInt((page - 1) * d.limit + 1)} to {formatInt(Math.min(page * d.limit, d.total))}{' '}
            of {formatInt(d.total)}
          </span>
        </div>
      )}
      {shown.listings && <InlineError>{shown.listings}</InlineError>}
    </div>
  );
}

function KeywordsStep({ f, put, shown }: StepProps) {
  const manual = f.targeting === 'manual';
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Ad group"
          error={shown.group}
          hint="Products and keywords that belong together."
        >
          <Input
            value={f.group}
            maxLength={200}
            onChange={(group) => {
              put({ group });
            }}
          />
        </Field>
        <Field
          label="Default bid in pounds"
          error={shown.bid}
          hint="The most a click may cost when a keyword has no bid of its own."
        >
          <Input
            inputMode="decimal"
            value={f.bid}
            onChange={(bid) => {
              put({ bid });
            }}
          />
        </Field>
      </div>
      {manual && (
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_160px]">
          <Field
            label="Keywords, one a line"
            error={shown.keywords}
            hint="At most 80 characters and 10 words each. They use the default bid; you can change each one later."
          >
            <TextArea
              rows={6}
              value={f.keywords}
              onChange={(keywords) => {
                put({ keywords });
              }}
            />
          </Field>
          <Field label="Match">
            <Select
              label="Match of the keywords"
              options={Object.entries(MATCH).map(([value, label]) => ({ value, label }))}
              value={f.match}
              onChange={(v) => {
                put({ match: (v ?? 'exact') as AdsMatchType });
              }}
            />
          </Field>
        </div>
      )}
      <Field
        label="Exact negatives, one a line (optional)"
        error={shown.negatives}
        hint="Searches the adverts must not show for."
      >
        <TextArea
          rows={3}
          value={f.negatives}
          onChange={(negatives) => {
            put({ negatives });
          }}
        />
      </Field>
    </div>
  );
}

function CheckStep({
  f,
  put,
  profiles,
}: Pick<StepProps, 'f' | 'put'> & { profiles: AdsProfile[] }) {
  const b = campaignBody(f);
  const keywords = b.targeting === 'manual' ? b.keywords.length : 0;
  return (
    <div className="flex flex-col gap-4">
      <dl>
        <DetailRow label="Campaign">{b.name}</DetailRow>
        <DetailRow label="Ads profile">{profiles.find((p) => p.id === f.profile)?.name}</DetailRow>
        <DetailRow label="Targeting">
          {b.targeting === 'auto'
            ? 'Automatic'
            : `Manual, ${counted(keywords, 'keyword', 'keywords')} as ${MATCH[f.match].toLowerCase()} match`}
        </DetailRow>
        <DetailRow label="Daily budget">
          <span className="num">{formatPence(b.daily_budget_pence)}</span>
        </DetailRow>
        <DetailRow label="Default bid">
          <span className="num">{formatPence(b.default_bid_pence)}</span>
        </DetailRow>
        <DetailRow label="Products">
          <span className="num">{formatInt(f.listings.length)}</span>
        </DetailRow>
        <DetailRow label="Negatives">
          <span className="num">{formatInt(b.negatives.length)}</span>
        </DetailRow>
        <DetailRow label="First day">
          <span className="num">{formatUkDate(f.start)}</span>
        </DetailRow>
      </dl>
      <label className="flex items-start gap-2.5">
        <input
          type="checkbox"
          className="mt-0.5 size-4"
          checked={f.switchOn}
          onChange={(e) => {
            put({ switchOn: e.target.checked });
          }}
        />
        <span>
          <span className="block font-medium">Switch it on when it is ready</span>
          <span className="block text-ink-muted">
            The campaign stays paused until every part is at Amazon, so it spends nothing before
            that. Without the tick it stays paused.
          </span>
        </span>
      </label>
    </div>
  );
}

const PARTS: Array<[AdsCampaignDraft['step'], string]> = [
  ['campaign', 'The campaign, paused'],
  ['ad_group', 'The ad group'],
  ['products', 'The products'],
  ['keywords', 'The bids and keywords'],
  ['negatives', 'The negatives'],
  ['switch_on', 'Switched on'],
];

/** How far the new campaign is. It goes on at Amazon when this is closed. */
function Progress({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const { set } = useAdsSearch();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['ads', 'draft', id],
    queryFn: () => adsApi.draft(id),
    refetchInterval: (s) => (s.state.data?.state === 'making' ? 1_500 : false),
  });
  const d = q.data;
  const done = d?.state === 'done';
  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: ['ads', 'campaigns'] });
  }, [done, qc]);
  const at = PARTS.findIndex(([s]) => s === d?.step);
  const resume = async () => {
    setBusy(true);
    setFailure(null);
    const r = await adsApi.resumeDraft(id).catch(() => undefined);
    setBusy(false);
    if (r?.ok) qc.setQueryData(['ads', 'draft', id], r.body);
    else setFailure('It could not go on. Try again in a few minutes.');
  };
  return (
    <Dialog
      open
      title={
        !d
          ? 'New campaign'
          : done
            ? `“${d.name}” is at Amazon`
            : d.state === 'stopped'
              ? `“${d.name}” stopped half way`
              : `Making “${d.name}”`
      }
      description={
        !d
          ? undefined
          : done
            ? d.switched_on
              ? 'It is switched on.'
              : 'It is paused. Switch it on in the list when you want it to start.'
            : d.state === 'stopped'
              ? 'What is at Amazon already stays paused, so it spends nothing.'
              : 'It stays paused until every part is at Amazon. You can close this; it goes on.'
      }
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {d?.state === 'stopped' && (
            <Button variant="primary" busy={busy} onClick={() => void resume()}>
              Go on from here
            </Button>
          )}
          {done && d.campaign_id && (
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                set({ campaign: d.campaign_id ?? undefined, draft: undefined }, true);
              }}
            >
              Open the campaign
            </Button>
          )}
        </>
      }
    >
      {q.isError ? (
        <Failed what="The new campaign" retry={() => void q.refetch()} />
      ) : !d ? (
        <div aria-busy className="h-48" />
      ) : (
        <>
          <ol className="flex flex-col gap-2.5" aria-live="polite">
            {PARTS.filter(([s]) => s !== 'switch_on' || d.switched_on || !done).map(
              ([s, label], i) => {
                const over = done || i < at;
                const here = !done && i === at;
                return (
                  <li
                    key={s}
                    className={cn('flex items-center gap-2', !over && !here && 'text-ink-muted')}
                  >
                    {over ? (
                      <Check className="size-4 text-success" aria-label="Done:" />
                    ) : here && d.state === 'stopped' ? (
                      <TriangleAlert className="size-4 text-danger" aria-label="Stopped at:" />
                    ) : here ? (
                      <LoaderCircle
                        className="size-4 motion-safe:animate-spin"
                        aria-label="Being made:"
                      />
                    ) : (
                      <CircleDashed className="size-4" aria-label="Still to do:" />
                    )}
                    {label}
                  </li>
                );
              },
            )}
          </ol>
          {d.problem && (
            <div className="mt-4">
              <InlineError>
                {d.problem === 'refused_by_amazon'
                  ? 'Amazon refused this part. Look at the campaign in the Amazon Ads console if it stops here again.'
                  : PROBLEM[d.problem]}
              </InlineError>
            </div>
          )}
          {failure && (
            <div className="mt-4">
              <InlineError>{failure}</InlineError>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
