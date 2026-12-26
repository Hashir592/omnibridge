/**
 * MSW mock of the Amazon Ads routes (M19), for T-0333. It follows the contract in
 * packages/contract/src/routes/advertising.ts and answers as the server does: 404 while the module
 * is off, permitted companies only, edits that wait before they are done, a rule that can be
 * switched on only after a dry run of its version. Synthetic data only.
 *
 * To see a refusal: an edit in "Competitor targets" finds another value at Amazon, and a new
 * campaign with "stop" in its name stops half way.
 */
import { HttpResponse, http } from 'msw/http';
import { addDays, todayLondon, weekday } from '../lib/dates.ts';
import type {
  AdProduct,
  AdsCampaignDraft,
  AdsChange,
  AdsCsvReport,
  AdsEdit,
  AdsEditPreview,
  AdsEditProblem,
  AdsFreshness,
  AdsImport,
  AdsMatchType,
  AdsMetrics,
  AdsNewCampaign,
  AdsRule,
  AdsRuleFields,
  AdsRuleInput,
  AdsRuleRun,
  AdsRuleRunItem,
  AdsSettings,
  AdsSettingsInput,
  AdsState,
} from '../routes/advertising/api.ts';
import { uid } from './ids.ts';
import { rng } from './random.ts';
import { advertisingOn, currentSession } from './session.ts';
import { skus } from './stock.ts';

const WAIT_MS = 4_000;
const TRY_MS = 1_200;
const HISTORY_DAYS = 160;

type Counts = Pick<
  AdsMetrics,
  'impressions' | 'clicks' | 'spend_pence' | 'sales_pence' | 'orders' | 'units'
>;
const NONE: Counts = {
  impressions: 0,
  clicks: 0,
  spend_pence: 0,
  sales_pence: 0,
  orders: 0,
  units: 0,
};
const KEYS = Object.keys(NONE) as Array<keyof Counts>;
const each = (of: (k: keyof Counts) => number): Counts =>
  Object.fromEntries(KEYS.map((k) => [k, of(k)])) as unknown as Counts;
const add = (a: Counts, b: Counts) => each((k) => a[k] + b[k]);
const div = (a: number, b: number, by: number) => (b === 0 ? null : Math.round((a * by) / b));
const withRatios = (c: Counts): AdsMetrics => ({
  ...c,
  acos_bp: div(c.spend_pence, c.sales_pence, 10_000),
  roas_hundredths: div(c.sales_pence, c.spend_pence, 100),
  ctr_bp: div(c.clicks, c.impressions, 10_000),
  cpc_pence: div(c.spend_pence, c.clicks, 1),
});

// ---- The seed ----------------------------------------------------------------------------------

interface Profile {
  id: string;
  company_id: string;
  name: string;
  source: 'amazon' | 'csv';
  can_edit: boolean;
}
interface Campaign {
  id: string;
  profile: Profile;
  amazon_campaign_id: string;
  name: string;
  ad_product: AdProduct;
  targeting: 'auto' | 'manual' | null;
  state: AdsState;
  budget: { period: 'daily' | 'lifetime'; amount_pence: number } | null;
  /** Clicks on an ordinary day. */
  size: number;
  cpc: number;
  /** Orders per 100 clicks; 0 sells nothing. */
  rate: number;
}
interface AdGroup {
  id: string;
  campaign: Campaign;
  name: string;
  state: AdsState;
  default_bid_pence: number | null;
}
interface Target {
  id: string;
  group: AdGroup;
  kind: 'keyword' | 'product' | 'auto';
  text: string;
  match_type: AdsMatchType | null;
  state: AdsState;
  bid_pence: number | null;
}
interface Negative {
  id: string;
  campaign: Campaign;
  group: AdGroup | null;
  text: string;
  match_type: 'exact' | 'phrase';
}

let profiles: Profile[] = [];
let campaigns: Campaign[] = [];
let groups: AdGroup[] = [];
let targets: Target[] = [];
let negatives: Negative[] = [];
let changes: AdsChange[] = [];
let drafts: Array<AdsCampaignDraft & { body: AdsNewCampaign; since: number; resumed: boolean }> =
  [];
let rules: AdsRule[] = [];
let runs: Array<{ run: AdsRuleRun; items: AdsRuleRunItem[] }> = [];
/** Dry runs that are still being worked out, and from when on they are done. */
let trying: Array<{ at: number; rule: AdsRule; done: (typeof runs)[number] }> = [];
let settings: AdsSettings;
let made = 0;
/** Days uploaded per company, so the same file twice replaces itself (ADS-5). */
let uploaded = new Map<string, Set<string>>();

const SEED: Array<
  [
    name: string,
    product: AdProduct,
    targeting: 'auto' | 'manual' | null,
    budget: number,
    size: number,
    cpc: number,
    rate: number,
  ]
> = [
  ['Kitchen storage, exact', 'sponsored_products', 'manual', 4_000, 58, 46, 11],
  ['Tea and coffee, discovery', 'sponsored_products', 'auto', 2_500, 41, 38, 7],
  ['Chopping boards', 'sponsored_products', 'manual', 2_500, 33, 61, 9],
  ['Brand shelf', 'sponsored_brands', null, 3_000, 26, 72, 8],
  ['Seen it before', 'sponsored_display', null, 1_500, 18, 44, 4],
  ['Gift ideas', 'sponsored_products', 'auto', 1_500, 30, 35, 6],
  ['Competitor targets', 'sponsored_products', 'manual', 2_000, 22, 88, 3],
  ['Towels and linen', 'sponsored_products', 'manual', 1_500, 17, 52, 8],
  ['Bathroom hooks', 'sponsored_products', 'manual', 1_000, 9, 41, 0],
  ['Garden pots', 'sponsored_products', 'auto', 1_000, 12, 33, 5],
  ['Christmas table', 'sponsored_products', 'manual', 6_000, 64, 58, 13],
  ['Clearance', 'sponsored_products', 'auto', 1_000, 0, 30, 0],
];
const WORDS = [
  'wooden chopping board',
  'large kitchen storage jars',
  'airtight food container',
  'copper mug',
  'linen tablecloth',
  'oak shelf bracket',
  'tea set for two',
  'plant pot indoor',
];
const WASTED = [
  'free chopping board',
  'tea set for kids toy',
  'plant pot plastic bulk',
  // Longer than Amazon takes as a negative.
  'how do you clean an old copper mug that was left out all winter',
  'round tablecloth 3m',
];
const AUTO = ['close_match', 'loose_match', 'substitutes', 'complements'];

export function resetAdsMock(): void {
  const p1: Profile = {
    id: uid('ads_profile_1'),
    company_id: 'co_1',
    name: 'Northfield UK',
    source: 'amazon',
    can_edit: true,
  };
  const p2: Profile = {
    id: uid('ads_profile_2'),
    company_id: 'co_2',
    name: 'Harbour, uploaded reports',
    source: 'csv',
    can_edit: false,
  };
  profiles = [p1, p2];
  campaigns = SEED.map(([name, ad_product, targeting, budget, size, cpc, rate], i) => ({
    id: uid(`ads_cmp_${String(i)}`),
    profile: p1,
    amazon_campaign_id: String(40_010_000 + i * 731),
    name,
    ad_product,
    targeting,
    state: i === 9 ? 'paused' : 'enabled',
    budget: { period: 'daily' as const, amount_pence: budget },
    size,
    cpc,
    rate,
  }));
  campaigns.push({
    id: uid('ads_cmp_csv'),
    profile: p2,
    amazon_campaign_id: '50010001',
    name: 'Harbour bestsellers',
    ad_product: 'sponsored_products',
    targeting: 'manual',
    state: 'enabled',
    budget: null,
    size: 24,
    cpc: 49,
    rate: 8,
  });
  groups = [];
  targets = [];
  campaigns.forEach((c, i) => {
    const sp = c.ad_product === 'sponsored_products';
    const names = i % 4 === 0 ? ['Main range', 'New lines'] : ['Main range'];
    names.forEach((name, g) => {
      const group: AdGroup = {
        id: uid(`ads_grp_${String(i)}_${String(g)}`),
        campaign: c,
        name,
        state: 'enabled',
        default_bid_pence: sp && c.budget ? c.cpc + 6 : null,
      };
      groups.push(group);
      if (!sp) return;
      const texts = c.targeting === 'auto' ? AUTO : WORDS.slice((i + g) % 4, ((i + g) % 4) + 4);
      texts.forEach((text, t) => {
        targets.push({
          id: uid(`ads_tgt_${String(i)}_${String(g)}_${String(t)}`),
          group,
          kind: c.targeting === 'auto' ? 'auto' : 'keyword',
          text,
          match_type:
            c.targeting === 'auto'
              ? null
              : ((['exact', 'phrase', 'broad'] as const)[t % 3] ?? null),
          state: 'enabled',
          bid_pence: t === 3 || !c.budget ? null : c.cpc + t * 5,
        });
      });
    });
  });
  negatives = groups.slice(0, 2).map((g, i) => ({
    id: uid(`ads_neg_${String(i)}`),
    campaign: g.campaign,
    group: i === 0 ? null : g,
    text: i === 0 ? 'second hand' : 'plastic',
    match_type: i === 0 ? 'phrase' : 'exact',
  }));
  settings = {
    negative_min_spend_pence: 500,
    negative_days: 30,
    provisional_days: 14,
    rule_wait_days: 7,
    rule_max_changes: 100,
    version: 1,
  };
  changes = [];
  drafts = [];
  trying = [];
  runs = [];
  uploaded = new Map([['co_2', new Set(daysOf(addDays(todayLondon(), -45), yesterday()))]]);
  const hour = 3_600_000;
  const past = (h: number) => new Date(Date.now() - h * hour).toISOString();
  const [first, second, , , , , competitor] = campaigns;
  const log = (
    over: Partial<AdsChange> & Pick<AdsChange, 'kind' | 'label' | 'old_value' | 'new_value'>,
    c: Campaign | undefined,
    h: number,
  ) => {
    made += 1;
    changes.push({
      id: uid(`ads_chg_${String(made)}`),
      batch_id: uid(`ads_batch_${String(made)}`),
      profile_id: p1.id,
      company_id: p1.company_id,
      campaign: c ? { id: c.id, name: c.name } : null,
      state: 'done',
      problem: null,
      by: { kind: 'user', name: 'Sam Admin' },
      at: past(h),
      done_at: past(h - 0.01),
      ...over,
    });
  };
  log(
    { kind: 'campaign_budget', label: first?.name ?? '', old_value: 3_000, new_value: 4_000 },
    first,
    27,
  );
  log(
    {
      kind: 'campaign_budget',
      label: competitor?.name ?? '',
      old_value: 1_500,
      new_value: 2_500,
      state: 'failed',
      problem: 'changed_at_amazon',
    },
    competitor,
    26,
  );
  log(
    { kind: 'campaign_state', label: 'Garden pots', old_value: 'enabled', new_value: 'paused' },
    campaigns[9],
    50,
  );

  const base = {
    profile_id: p1.id,
    company_id: p1.company_id,
    campaign_ids: null,
    lookback_days: 14,
    max_change_bp: 2_500,
    min_bid_pence: 20,
    max_bid_pence: 250,
    version: 1,
    last_run: null,
  };
  rules = [
    {
      ...base,
      id: uid('ads_rule_1'),
      name: 'Cut bids on expensive keywords',
      applies_to: 'targets',
      conditions: [
        { metric: 'acos', is: 'above', value: 4_000 },
        { metric: 'clicks', is: 'at_least', value: 20 },
      ],
      action: { kind: 'bid_down', percent_bp: 1_500 },
      schedule: { kind: 'daily', time: '06:00' },
      position: 1,
      on: true,
      dry_run: { run_id: uid('ads_run_dry_1'), at: past(120) },
      next_run_at: `${addDays(todayLondon(), 1)}T06:00:00.000Z`,
    },
    {
      ...base,
      id: uid('ads_rule_2'),
      name: 'Pause keywords that sell little',
      applies_to: 'targets',
      campaign_ids: [second?.id ?? '', competitor?.id ?? ''],
      conditions: [
        { metric: 'spend', is: 'at_least', value: 1_500 },
        { metric: 'acos', is: 'above', value: 10_000 },
      ],
      lookback_days: 30,
      action: { kind: 'pause' },
      schedule: { kind: 'daily', time: '07:00' },
      position: 2,
      on: false,
      dry_run: null,
      next_run_at: null,
    },
    {
      ...base,
      id: uid('ads_rule_3'),
      name: 'Weekend budget',
      applies_to: 'campaigns',
      campaign_ids: [campaigns[5]?.id ?? ''],
      conditions: [],
      action: { kind: 'set_budget', amount_pence: 4_000 },
      schedule: { kind: 'budget_days', days: [6, 7] },
      position: 3,
      on: false,
      dry_run: null,
      next_run_at: null,
    },
  ];
  const [r1] = rules;
  if (r1) {
    const dry = runOf(r1, true, past(120), uid('ads_run_dry_1'));
    const real = runOf(r1, false, past(15), uid('ads_run_1'));
    runs.push(real, dry);
    r1.last_run = { id: real.run.id, at: real.run.started_at, state: 'done' };
    runs.push({
      run: {
        ...real.run,
        id: uid('ads_run_0'),
        state: 'stopped',
        stopped: 'old_data',
        range: null,
        items_checked: 0,
        items_matched: 0,
        changes: 0,
        started_at: past(39),
        finished_at: past(39),
      },
      items: [],
    });
  }
}

// ---- Days and figures --------------------------------------------------------------------------

const yesterday = () => addDays(todayLondon(), -1);
function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const hash = (s: string) => Array.from(s).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) | 0, 7);

function freshnessOf(p: Profile): AdsFreshness {
  const t = todayLondon();
  if (p.source === 'csv') {
    const days = [...(uploaded.get(p.company_id) ?? [])].sort();
    return {
      last_read_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      from: days[0] ?? null,
      to: days.at(-1) ?? null,
      provisional_from: null,
      history: 'none',
      late: false,
    };
  }
  return {
    last_read_at: new Date(Date.now() - 2.4 * 3_600_000).toISOString(),
    from: addDays(t, -HISTORY_DAYS),
    to: yesterday(),
    provisional_from: addDays(t, -settings.provisional_days),
    history: 'reading',
    late: false,
  };
}
/** The least fresh of some profiles. */
const freshest = (of: Profile[]): AdsFreshness | null => {
  const all = of.map(freshnessOf);
  const amazon = all.find((f) => f.history !== 'none');
  return amazon ?? all[0] ?? null;
};

function campaignDay(c: Campaign, day: string): Counts {
  const f = freshnessOf(c.profile);
  if (f.from === null || f.to === null || day < f.from || day > f.to) return NONE;
  if (c.size === 0 || (c.state === 'paused' && day > addDays(todayLondon(), -4))) return NONE;
  const r = rng(hash(c.id + day));
  const clicks = Math.round(c.size * (0.6 + r.next() * 0.7) * (weekday(day) > 4 ? 1.2 : 1));
  const orders = Math.floor((clicks * c.rate) / 100 + r.next());
  const sold = c.rate === 0 ? 0 : orders;
  return {
    clicks,
    impressions: clicks * r.int(90, 170),
    spend_pence: clicks * c.cpc + r.int(0, 40),
    orders: sold,
    units: sold === 0 ? 0 : sold + r.int(0, 2),
    sales_pence: sold * r.int(1_300, 2_100),
  };
}
const total = (c: Campaign, from: string, to: string): Counts =>
  daysOf(from, to).reduce((s, d) => add(s, campaignDay(c, d)), NONE);

/** One campaign's figures over its parts: they add up to it, to the penny. */
function split(whole: Counts, weights: number[], at: number): Counts {
  const all = weights.reduce((a, b) => a + b, 0) || 1;
  const share = (k: keyof Counts, i: number) => Math.floor((whole[k] * (weights[i] ?? 0)) / all);
  if (at < weights.length - 1) return each((k) => share(k, at));
  return each((k) => whole[k] - weights.slice(0, -1).reduce((n, _, i) => n + share(k, i), 0));
}

interface Range {
  from: string;
  to: string;
  before: { from: string; to: string };
}
function rangeOf(p: URLSearchParams): Range {
  const to = p.get('to') ?? yesterday();
  const from = p.get('from') ?? addDays(to, -29);
  const n = daysOf(from, to).length;
  const year = (d: string) => `${String(Number(d.slice(0, 4)) - 1)}${d.slice(4)}`;
  return {
    from,
    to,
    before:
      p.get('compare') === 'last_year'
        ? { from: year(from), to: year(to) }
        : { from: addDays(from, -n), to: addDays(from, -1) },
  };
}
const provisional = (ps: Profile[], to: string) =>
  ps.some((p) => {
    const f = freshnessOf(p);
    return f.provisional_from !== null && to >= f.provisional_from;
  });

// ---- Who may see what --------------------------------------------------------------------------

const problem = (status: number, code: string, detail?: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: code, status, code, ...(detail ? { detail } : {}) },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
const notFound = () => problem(404, 'not_found');

function gate(admin = false) {
  if (!advertisingOn()) return notFound();
  const s = currentSession();
  if (!s.tabs.includes('advertising') || (admin && !s.user.isAdmin))
    return problem(403, 'forbidden');
  return null;
}
function mine(p?: URLSearchParams): Profile[] {
  const allowed = new Set(currentSession().companies.map((c) => c.id));
  const company = p?.get('company_id');
  const profile = p?.get('profile_id');
  return profiles.filter(
    (x) =>
      allowed.has(x.company_id) &&
      (!company || x.company_id === company) &&
      (!profile || x.id === profile),
  );
}
const params = (request: Request) => new URL(request.url).searchParams;

function page<T>(rows: T[], p: URLSearchParams) {
  const at = Number(p.get('page') ?? 1);
  const limit = Number(p.get('limit') ?? 50);
  return {
    items: rows.slice((at - 1) * limit, at * limit),
    page: at,
    limit,
    total: rows.length,
    totalCapped: false,
  };
}

/** Rows with figures: search, order, page and the totals of all pages. */
function listed(
  p: URLSearchParams,
  ps: Profile[],
  rows: Array<{ row: object; name: string; now: Counts; old: Counts }>,
) {
  const r = rangeOf(p);
  const q = p.get('q')?.toLowerCase();
  const found = rows.filter((x) => !q || x.name.toLowerCase().includes(q));
  const sort = p.get('sort') ?? 'spend';
  const flip = p.get('order') === 'asc' ? 1 : -1;
  const of = (c: Counts) =>
    sort === 'sales'
      ? c.sales_pence
      : sort === 'orders'
        ? c.orders
        : sort === 'clicks'
          ? c.clicks
          : sort === 'impressions'
            ? c.impressions
            : c.spend_pence;
  found.sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name) * (p.get('order') === 'desc' ? -1 : 1);
    if (sort === 'acos') {
      const [x, y] = [withRatios(a.now).acos_bp, withRatios(b.now).acos_bp];
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return (x - y) * flip;
    }
    return (of(a.now) - of(b.now)) * flip;
  });
  const mark = provisional(ps, r.to);
  const sum = (k: 'now' | 'old') => withRatios(found.reduce((s, x) => add(s, x[k]), NONE));
  return HttpResponse.json({
    ...page(
      found.map((x) => ({
        ...x.row,
        metrics: withRatios(x.now),
        before: withRatios(x.old),
        provisional: mark,
      })),
      p,
    ),
    range: { from: r.from, to: r.to },
    before_range: r.before,
    totals: { metrics: sum('now'), before: sum('old'), provisional: mark },
    freshness: freshest(ps),
  });
}

/** The campaigns a list of parts is about. */
function scope(p: URLSearchParams) {
  const ps = mine(p);
  const only = p.get('campaign_id');
  const group = p.get('ad_group_id');
  return {
    ps,
    group,
    cs: campaigns.filter((c) => ps.includes(c.profile) && (!only || c.id === only)),
  };
}
const open = (id: string, kinds: Array<AdsChange['kind']>, label: string) => {
  const own = changes.filter(
    (c) =>
      kinds.includes(c.kind) && c.label === label && (c.campaign === null || c.campaign.id === id),
  );
  const last = [...own].sort((a, b) => b.at.localeCompare(a.at))[0];
  return {
    waiting_changes: own.filter((c) => c.state === 'waiting' || c.state === 'sending').length,
    last_change_failed: last?.state === 'failed',
  };
};
const campaignRow = (c: Campaign) => ({
  id: c.id,
  profile_id: c.profile.id,
  company_id: c.profile.company_id,
  amazon_campaign_id: c.amazon_campaign_id,
  name: c.name,
  ad_product: c.ad_product,
  targeting: c.targeting,
  state: c.state,
  budget: c.budget,
  ...open(c.id, ['campaign_state', 'campaign_budget'], c.name),
});
const parents = (c: Campaign, g: AdGroup | null) => ({
  campaign: { id: c.id, name: c.name },
  ad_group: g ? { id: g.id, name: g.name } : null,
});
const groupWeights = (c: Campaign) => groups.filter((g) => g.campaign === c).map((_, i) => 3 - i);
const targetsOf = (c: Campaign) => targets.filter((t) => t.group.campaign === c);
const weightsOf = (n: number) => Array.from({ length: n }, (_, i) => n - i);

function targetRows(cs: Campaign[], r: Range) {
  return cs.flatMap((c) => {
    const inIt = targetsOf(c);
    const w = weightsOf(inIt.length);
    const now = total(c, r.from, r.to);
    const old = total(c, r.before.from, r.before.to);
    return inIt.map((t, i) => ({ t, now: split(now, w, i), old: split(old, w, i) }));
  });
}

/** Terms: the first two of a campaign sell, the rest cost money and sell nothing (AD-4). */
function termRows(cs: Campaign[], r: Range) {
  return cs
    .filter((c) => c.ad_product === 'sponsored_products')
    .flatMap((c, n) => {
      const g = groups.find((x) => x.campaign === c);
      const t = targetsOf(c)[0];
      if (!g || !t) return [];
      const now = total(c, r.from, r.to);
      const old = total(c, r.before.from, r.before.to);
      const good = [WORDS[n % 8] ?? '', `${WORDS[(n + 3) % 8] ?? ''} set`];
      const bad = [WASTED[n % 5] ?? '', `${WASTED[(n + 2) % 5] ?? ''} cheap`];
      return [...good, ...bad].map((term, i) => {
        const part = (whole: Counts): Counts => {
          const x = split(whole, [6, 3, 2, 1, 1], i);
          return i < 2 ? x : { ...x, orders: 0, units: 0, sales_pence: 0 };
        };
        return { term, c, g, t, now: part(now), old: part(old) };
      });
    });
}

// ---- Edits -------------------------------------------------------------------------------------

const LIMIT = { bid: [2, 100_000], budget: [100, 100_000_000] } as const;
const outside = (v: number, [lo, hi]: readonly [number, number]) => v < lo || v > hi;

/** What an edit is about, its values, and why it cannot be sent. */
function look(e: AdsEdit): {
  label: string;
  campaign: Campaign | undefined;
  old: number | string | null;
  next: number | string;
  problem: AdsEditProblem | null;
  double: boolean;
} {
  const allowed = mine();
  const group =
    'ad_group_id' in e && e.ad_group_id !== null
      ? groups.find((g) => g.id === e.ad_group_id)
      : undefined;
  const target = 'target_id' in e ? targets.find((t) => t.id === e.target_id) : undefined;
  const found =
    'campaign_id' in e
      ? campaigns.find((c) => c.id === e.campaign_id)
      : (group ?? target?.group)?.campaign;
  const campaign = found && allowed.includes(found.profile) ? found : undefined;
  const label =
    e.kind === 'keyword_add' || e.kind === 'negative_add'
      ? e.text
      : (target?.text ?? group?.name ?? campaign?.name ?? '');
  const out = (
    old: number | string | null,
    next: number | string,
    why: AdsEditProblem | null = null,
    double = false,
  ) => ({
    label,
    campaign,
    old,
    next,
    double,
    problem: !campaign
      ? ('not_found' as const)
      : !campaign.profile.can_edit
        ? ('read_only' as const)
        : why,
  });
  switch (e.kind) {
    case 'campaign_state':
    case 'target_state':
      return out(e.from_state, e.state, e.from_state === e.state ? 'no_change' : null);
    case 'campaign_budget':
      return out(
        e.from_pence,
        e.amount_pence,
        outside(e.amount_pence, LIMIT.budget)
          ? 'out_of_range'
          : e.amount_pence === e.from_pence
            ? 'no_change'
            : null,
        e.amount_pence > 2 * e.from_pence,
      );
    case 'ad_group_bid':
    case 'target_bid': {
      const from = e.from_pence ?? target?.group.default_bid_pence ?? null;
      return out(
        e.from_pence,
        e.bid_pence,
        outside(e.bid_pence, LIMIT.bid)
          ? 'out_of_range'
          : e.bid_pence === e.from_pence
            ? 'no_change'
            : null,
        from !== null && e.bid_pence > 2 * from,
      );
    }
    case 'keyword_add':
      return out(
        null,
        e.match_type,
        targets.some(
          (t) =>
            t.group === group &&
            t.text.toLowerCase() === e.text.toLowerCase() &&
            t.match_type === e.match_type,
        )
          ? 'already_there'
          : null,
      );
    case 'negative_add':
      return out(
        null,
        e.match_type,
        negatives.some(
          (n) =>
            n.campaign === campaign &&
            n.group === (group ?? null) &&
            n.text.toLowerCase() === e.text.toLowerCase() &&
            n.match_type === e.match_type,
        )
          ? 'already_there'
          : null,
      );
  }
}

function apply(e: AdsEdit): void {
  const { campaign: c } = look(e);
  if (!c) return;
  if (e.kind === 'campaign_state') c.state = e.state;
  if (e.kind === 'campaign_budget' && c.budget)
    c.budget = { ...c.budget, amount_pence: e.amount_pence };
  const g = 'ad_group_id' in e ? groups.find((x) => x.id === e.ad_group_id) : undefined;
  const t = 'target_id' in e ? targets.find((x) => x.id === e.target_id) : undefined;
  if (e.kind === 'ad_group_bid' && g) g.default_bid_pence = e.bid_pence;
  if (e.kind === 'target_state' && t) t.state = e.state;
  if (e.kind === 'target_bid' && t) t.bid_pence = e.bid_pence;
  if (e.kind === 'keyword_add' && g)
    targets.push({
      id: crypto.randomUUID(),
      group: g,
      kind: 'keyword',
      text: e.text,
      match_type: e.match_type,
      state: 'enabled',
      bid_pence: e.bid_pence,
    });
  if (e.kind === 'negative_add')
    negatives.push({
      id: crypto.randomUUID(),
      campaign: c,
      group: g ?? null,
      text: e.text,
      match_type: e.match_type,
    });
}

let queued: Array<{ id: string; edit: AdsEdit; at: number }> = [];
/** Moves what has waited long enough: waiting, then sending, then done or failed. */
function settle(): void {
  const now = Date.now();
  for (const q of queued) {
    const c = changes.find((x) => x.id === q.id);
    if (!c) continue;
    if (now - q.at >= WAIT_MS) {
      const moved = c.campaign?.name === 'Competitor targets';
      if (!moved) apply(q.edit);
      Object.assign(c, {
        state: moved ? 'failed' : 'done',
        problem: moved ? 'changed_at_amazon' : null,
        done_at: new Date(now).toISOString(),
      });
    } else if (now - q.at >= WAIT_MS / 2) c.state = 'sending';
  }
  queued = queued.filter((q) => now - q.at < WAIT_MS);
  for (const d of drafts) if (d.state === 'making') moveDraft(d, now);
  for (const t of trying.filter((x) => x.at <= now)) {
    runs = runs.map((x) => (x.run.id === t.done.run.id ? t.done : x));
    if (t.rule.version === t.done.run.rule_version)
      t.rule.dry_run = { run_id: t.done.run.id, at: new Date(t.at).toISOString() };
  }
  trying = trying.filter((x) => x.at > now);
}

const DRAFT_STEPS = [
  'campaign',
  'ad_group',
  'products',
  'keywords',
  'negatives',
  'switch_on',
] as const;
function moveDraft(d: (typeof drafts)[number], now: number): void {
  const at = Math.floor((now - d.since) / 900) + (d.resumed ? 2 : 0);
  if (/\bstop/i.test(d.name) && !d.resumed && at >= 2) {
    Object.assign(d, { state: 'stopped', step: 'products', problem: 'refused_by_amazon' });
    return;
  }
  const step = DRAFT_STEPS[at];
  if (step) {
    d.step = step;
    return;
  }
  const profile = profiles.find((p) => p.id === d.profile_id);
  if (!profile) return;
  const c: Campaign = {
    id: crypto.randomUUID(),
    profile,
    amazon_campaign_id: String(60_000_000 + campaigns.length),
    name: d.name,
    ad_product: 'sponsored_products',
    targeting: d.targeting,
    state: d.body.switch_on ? 'enabled' : 'paused',
    budget: { period: 'daily', amount_pence: d.body.daily_budget_pence },
    size: 0,
    cpc: d.body.default_bid_pence,
    rate: 0,
  };
  const g: AdGroup = {
    id: crypto.randomUUID(),
    campaign: c,
    name: d.body.ad_group_name,
    state: 'enabled',
    default_bid_pence: d.body.default_bid_pence,
  };
  campaigns.push(c);
  groups.push(g);
  const keywords =
    d.body.targeting === 'manual'
      ? d.body.keywords
      : AUTO.map((text) => ({ text, match_type: null, bid_pence: null }));
  for (const k of keywords)
    targets.push({
      id: crypto.randomUUID(),
      group: g,
      kind: k.match_type === null ? 'auto' : 'keyword',
      text: k.text,
      match_type: k.match_type,
      state: 'enabled',
      bid_pence: k.bid_pence,
    });
  for (const n of d.body.negatives)
    negatives.push({ id: crypto.randomUUID(), campaign: c, group: g, ...n });
  d.state = 'done';
  d.step = 'switch_on';
  d.problem = null;
  d.switched_on = d.body.switch_on;
  d.campaign_id = c.id;
}
const draftView = (d: (typeof drafts)[number]): AdsCampaignDraft => ({
  id: d.id,
  profile_id: d.profile_id,
  name: d.name,
  targeting: d.targeting,
  state: d.state,
  step: d.step,
  problem: d.problem,
  switched_on: d.switched_on,
  campaign_id: d.campaign_id,
  created_at: d.created_at,
});

function previewOf(edits: AdsEdit[]): AdsEditPreview {
  const seen = edits.map(look);
  const confirm: AdsEditPreview['confirm'] = [];
  if (edits.length >= 2) confirm.push('bulk');
  if (seen.some((x) => x.double)) confirm.push('more_than_double');
  const touched = [...new Set(seen.flatMap((x) => (x.campaign ? [x.campaign] : [])))];
  const ps = [...new Set(touched.map((c) => c.profile))];
  return {
    items: seen.map((x) => ({ label: x.label, problem: x.problem, more_than_double: x.double })),
    confirm,
    accounts: ps.map((p) => ({
      id: 'ads_1',
      display_name: 'Amazon Ads · Northfield',
      company_id: p.company_id,
      paused: false,
    })),
    daily_budgets_after_pence: touched.reduce((n, c) => {
      const e = edits.find((x) => x.kind === 'campaign_budget' && x.campaign_id === c.id);
      if (c.budget?.period !== 'daily') return n;
      return n + (e?.kind === 'campaign_budget' ? e.amount_pence : c.budget.amount_pence);
    }, 0),
  };
}

// ---- Rules -------------------------------------------------------------------------------------

function meets(m: AdsMetrics, r: Pick<AdsRule, 'conditions'>): boolean {
  return r.conditions.every((c) => {
    const v = {
      spend: m.spend_pence,
      sales: m.sales_pence,
      orders: m.orders,
      clicks: m.clicks,
      impressions: m.impressions,
      acos: m.acos_bp,
      roas: m.roas_hundredths,
      cpc: m.cpc_pence,
    }[c.metric];
    if (v === null) return false;
    return {
      above: v > c.value,
      below: v < c.value,
      at_least: v >= c.value,
      at_most: v <= c.value,
    }[c.is];
  });
}

function runOf(rule: AdsRule, dry: boolean, at: string, id: string = crypto.randomUUID()) {
  const to = yesterday();
  const from = addDays(to, 1 - rule.lookback_days);
  const r: Range = { from, to, before: { from, to } };
  const cs = campaigns.filter(
    (c) =>
      c.profile.id === rule.profile_id &&
      (rule.campaign_ids === null || rule.campaign_ids.includes(c.id)),
  );
  const items: AdsRuleRunItem[] = [];
  let checked = 0;
  const { action } = rule;
  const push = (
    label: string,
    c: Campaign,
    kind: AdsRuleRunItem['action'],
    old_value: number | string | null,
    new_value: number | string | null,
    metrics: AdsMetrics | null,
    capped = false,
    skipped: AdsRuleRunItem['skipped'] = null,
  ) =>
    items.push({
      label,
      campaign: { id: c.id, name: c.name },
      action: kind,
      old_value,
      new_value: skipped ? null : new_value,
      metrics,
      capped,
      skipped,
      change_id: null,
      state: dry || skipped ? null : 'done',
      problem: null,
    });
  if (action.kind === 'add_negative_exact') {
    for (const x of termRows(cs, r)) {
      checked += 1;
      const m = withRatios(x.now);
      if (meets(m, rule)) push(x.term, x.c, 'negative', null, 'exact', m);
    }
  } else if (rule.applies_to === 'campaigns') {
    for (const c of cs) {
      checked += 1;
      const m = withRatios(total(c, from, to));
      if (rule.schedule.kind === 'daily' && !meets(m, rule)) continue;
      const shown = rule.schedule.kind === 'daily' ? m : null;
      if (action.kind === 'pause')
        push(
          c.name,
          c,
          'pause',
          c.state,
          'paused',
          shown,
          false,
          c.state === 'paused' ? 'no_change' : null,
        );
      else if (action.kind === 'set_budget' && c.budget) {
        const old = c.budget.amount_pence;
        const step = Math.floor((old * rule.max_change_bp) / 10_000);
        const next =
          rule.schedule.kind === 'budget_days'
            ? action.amount_pence
            : Math.min(old + step, Math.max(old - step, action.amount_pence));
        push(
          c.name,
          c,
          'budget',
          old,
          next,
          shown,
          next !== action.amount_pence,
          next === old ? 'no_change' : null,
        );
      }
    }
  } else {
    const rows =
      rule.applies_to === 'targets'
        ? targetRows(cs, r).map((x) => ({
            label: x.t.text,
            c: x.t.group.campaign,
            now: x.now,
            bid: x.t.bid_pence ?? x.t.group.default_bid_pence,
            state: x.t.state,
          }))
        : cs.flatMap((c) => {
            const w = groupWeights(c);
            return groups
              .filter((g) => g.campaign === c)
              .map((g, i) => ({
                label: g.name,
                c,
                now: split(total(c, from, to), w, i),
                bid: g.default_bid_pence,
                state: g.state,
              }));
          });
    rows.forEach((x, i) => {
      checked += 1;
      const m = withRatios(x.now);
      if (!meets(m, rule)) return;
      if (action.kind === 'pause') {
        push(
          x.label,
          x.c,
          'pause',
          x.state,
          'paused',
          m,
          false,
          x.state === 'paused' ? 'no_change' : null,
        );
        return;
      }
      if (x.bid === null || (action.kind !== 'bid_down' && action.kind !== 'bid_up')) return;
      const bp = Math.min(action.percent_bp, rule.max_change_bp);
      const delta = Math.round((x.bid * bp) / 10_000);
      const want = action.kind === 'bid_down' ? x.bid - delta : x.bid + delta;
      const next = Math.min(rule.max_bid_pence, Math.max(rule.min_bid_pence, want));
      push(
        x.label,
        x.c,
        'bid',
        x.bid,
        next,
        m,
        next !== want || bp !== action.percent_bp,
        i % 5 === 4 ? 'changed_recently' : next === x.bid ? 'at_limit' : null,
      );
    });
  }
  const run: AdsRuleRun = {
    id,
    rule_id: rule.id,
    rule_name: rule.name,
    rule_version: rule.version,
    dry,
    state: 'done',
    stopped: null,
    range: { from, to },
    items_checked: checked,
    items_matched: items.length,
    changes: items.filter((i) => i.skipped === null).length,
    started_at: at,
    finished_at: at,
  };
  return { run, items };
}
const ruleOf = (id: unknown) =>
  rules.find((r) => r.id === id && mine().some((p) => p.id === r.profile_id));

// ---- Uploaded reports --------------------------------------------------------------------------

/** Reads a console report as the server does: every row or none, each problem with its line. */
function importReport(b: AdsImport): AdsCsvReport {
  const [head = '', ...lines] = b.csv
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  const cols = head.split(',').map((h) => h.trim().toLowerCase());
  const at = (name: string) => cols.findIndex((c) => c.startsWith(name));
  const errors: AdsCsvReport['errors'] = [];
  for (const need of ['date', 'campaign', 'impressions', 'clicks', 'spend'])
    if (at(need) < 0)
      errors.push({
        line: 1,
        code: need === 'date' ? 'not_daily' : 'column_missing',
        column: need,
      });
  if (
    errors.length === 0 &&
    cols.some((c) => c.includes('search term')) !== (b.report === 'search_terms')
  )
    errors.push({ line: 1, code: 'other_report', column: null });
  const days: string[] = [];
  let sum = NONE;
  if (errors.length === 0)
    lines.forEach((line, i) => {
      const cell = line.split(',').map((x) => x.trim());
      const day = cell[at('date')] ?? '';
      const num = (n: string) => Number((cell[at(n)] ?? '0').replace(/[£,]/g, ''));
      const bad = !/^\d{4}-\d\d-\d\d$/.test(day)
        ? 'date'
        : ['impressions', 'clicks', 'spend'].find((n) => !(num(n) >= 0));
      if (bad) {
        errors.push({ line: i + 2, code: 'invalid', column: bad });
        return;
      }
      if (day > todayLondon()) {
        errors.push({ line: i + 2, code: 'date_in_future', column: 'date' });
        return;
      }
      if (at('currency') >= 0 && cell[at('currency')] !== 'GBP') {
        const code = cell[at('currency')] ? 'not_gbp' : 'currency_missing';
        errors.push({ line: i + 2, code, column: 'currency' });
        return;
      }
      days.push(day);
      const has = (n: string) => (at(n) < 0 ? 0 : num(n));
      sum = add(sum, {
        impressions: num('impressions'),
        clicks: num('clicks'),
        spend_pence: Math.round(num('spend') * 100),
        sales_pence: Math.round(has('sales') * 100),
        orders: has('orders'),
        units: has('units'),
      });
    });
  const own = uploaded.get(b.company_id) ?? new Set<string>();
  const unique = [...new Set(days)].sort();
  const applied = !b.dry_run && errors.length === 0 && days.length > 0;
  const days_replaced = unique.filter((d) => own.has(d)).length;
  if (applied) {
    uploaded.set(b.company_id, new Set([...own, ...unique]));
    if (!profiles.some((p) => p.company_id === b.company_id))
      profiles.push({
        id: uid(`ads_profile_csv_${b.company_id}`),
        company_id: b.company_id,
        name: 'Uploaded reports',
        source: 'csv',
        can_edit: false,
      });
  }
  return {
    rows: lines.length,
    valid: days.length,
    applied,
    errors: errors.slice(0, 100),
    range: unique.length > 0 ? { from: unique[0] ?? '', to: unique.at(-1) ?? '' } : null,
    days_replaced,
    totals: withRatios(sum),
  };
}

resetAdsMock();

export const adsHandlers = [
  http.get(
    '*/api/advertising/profiles',
    ({ request }) =>
      gate() ??
      HttpResponse.json({
        items: mine(params(request)).map((p) => ({ ...p, freshness: freshnessOf(p) })),
      }),
  ),
  http.get('*/api/advertising/summary', ({ request }) => {
    const no = gate();
    if (no) return no;
    const p = params(request);
    const { ps, cs } = scope(p);
    const type = p.get('ad_product');
    const own = cs.filter((c) => !type || c.ad_product === type);
    const r = rangeOf(p);
    const series = (from: string, to: string) =>
      daysOf(from, to).map((day) => ({
        day,
        metrics: withRatios(own.reduce((s, c) => add(s, campaignDay(c, day)), NONE)),
      }));
    const sum = (s: Array<{ metrics: AdsMetrics }>) =>
      withRatios(s.reduce((n, d) => add(n, d.metrics), NONE));
    const now = series(r.from, r.to);
    const old = series(r.before.from, r.before.to);
    return HttpResponse.json({
      range: { from: r.from, to: r.to },
      before_range: r.before,
      metrics: sum(now),
      before: sum(old),
      provisional: provisional(ps, r.to),
      series: now,
      before_series: old,
      freshness: freshest(ps),
    });
  }),
  http.get('*/api/advertising/campaigns', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const { ps, cs } = scope(p);
    const r = rangeOf(p);
    const type = p.get('ad_product');
    const state = p.get('state');
    return listed(
      p,
      ps,
      cs
        .filter((c) => (!type || c.ad_product === type) && (!state || c.state === state))
        .map((c) => ({
          row: campaignRow(c),
          name: c.name,
          now: total(c, r.from, r.to),
          old: total(c, r.before.from, r.before.to),
        })),
    );
  }),
  http.get('*/api/advertising/campaigns/:id', ({ params: path }) => {
    const no = gate();
    if (no) return no;
    settle();
    const c = campaigns.find((x) => x.id === path.id && mine().includes(x.profile));
    if (!c) return notFound();
    const sp = c.ad_product === 'sponsored_products' && c.budget !== null;
    return HttpResponse.json({
      ...campaignRow(c),
      start_date: c.budget ? addDays(todayLondon(), -200) : null,
      end_date: null,
      bid_strategy: sp ? 'down_only' : null,
      ad_groups: groups.filter((g) => g.campaign === c).length,
      read_at: new Date(Date.now() - 2.4 * 3_600_000).toISOString(),
    });
  }),
  http.get('*/api/advertising/ad-groups', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const { ps, cs } = scope(p);
    const r = rangeOf(p);
    return listed(
      p,
      ps,
      cs.flatMap((c) => {
        const w = groupWeights(c);
        const now = total(c, r.from, r.to);
        const old = total(c, r.before.from, r.before.to);
        return groups
          .filter((g) => g.campaign === c)
          .map((g, i) => ({
            row: {
              id: g.id,
              campaign: { id: c.id, name: c.name },
              name: g.name,
              state: g.state,
              default_bid_pence: g.default_bid_pence,
              ...open(c.id, ['ad_group_bid'], g.name),
            },
            name: g.name,
            now: split(now, w, i),
            old: split(old, w, i),
          }));
      }),
    );
  }),
  http.get('*/api/advertising/targets', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const { ps, cs, group } = scope(p);
    return listed(
      p,
      ps,
      targetRows(cs, rangeOf(p))
        .filter((x) => !group || x.t.group.id === group)
        .map(({ t, now, old }) => ({
          row: {
            id: t.id,
            ...parents(t.group.campaign, t.group),
            kind: t.kind,
            text: t.text,
            match_type: t.match_type,
            state: t.state,
            bid_pence: t.bid_pence,
            ...open(t.group.campaign.id, ['target_bid', 'target_state'], t.text),
          },
          name: t.text,
          now,
          old,
        })),
    );
  }),
  http.get('*/api/advertising/search-terms', ({ request }) => {
    const no = gate();
    if (no) return no;
    const p = params(request);
    const { ps, cs, group } = scope(p);
    return listed(
      p,
      ps,
      termRows(cs, rangeOf(p))
        .filter((x) => (!group || x.g.id === group) && x.now.clicks > 0)
        .map((x) => ({
          row: {
            ...parents(x.c, x.g),
            term: x.term,
            target: { id: x.t.id, text: x.t.text },
          },
          name: x.term,
          now: x.now,
          old: x.old,
        })),
    );
  }),
  http.get('*/api/advertising/products', ({ request }) => {
    const no = gate();
    if (no) return no;
    const p = params(request);
    const { ps, cs } = scope(p);
    const r = rangeOf(p);
    const linked = skus.filter((s) => !s.bundle);
    const by = new Map<number, { now: Counts; old: Counts }>();
    for (const c of cs) {
      const n = campaigns.indexOf(c);
      // Amazon names no product for Sponsored Brands (AD-6).
      const at = c.ad_product === 'sponsored_brands' ? [-1] : [n % 9, (n + 4) % 9, 20 + (n % 2)];
      const now = total(c, r.from, r.to);
      const old = total(c, r.before.from, r.before.to);
      at.forEach((k, i) => {
        const w = weightsOf(at.length);
        const had = by.get(k) ?? { now: NONE, old: NONE };
        by.set(k, { now: add(had.now, split(now, w, i)), old: add(had.old, split(old, w, i)) });
      });
    }
    return listed(
      p,
      ps,
      [...by].map(([k, f]) => {
        const s = linked[k];
        const known = k >= 0 && k < 20 && s;
        return {
          row: {
            asin: k < 0 ? null : `B0EXAMPLE${String(k).padStart(2, '0')}`,
            seller_sku: k < 0 ? null : known ? s.sku : `OLD-SKU-${String(k)}`,
            master_sku: known ? { id: uid(s.id), sku: s.sku, title: s.title } : null,
          },
          name: known
            ? `${s.sku} ${s.title}`
            : k < 0
              ? 'Not linked to a SKU'
              : `OLD-SKU-${String(k)}`,
          ...f,
        };
      }),
    );
  }),
  http.get('*/api/advertising/negatives', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const { cs, group } = scope(p);
    const q = p.get('q')?.toLowerCase();
    return HttpResponse.json(
      page(
        negatives
          .filter(
            (n) =>
              cs.includes(n.campaign) &&
              (!group || n.group?.id === group) &&
              (!q || n.text.toLowerCase().includes(q)),
          )
          .map((n) => ({
            id: n.id,
            ...parents(n.campaign, n.group),
            text: n.text,
            match_type: n.match_type,
            state: 'enabled',
          })),
        p,
      ),
    );
  }),

  http.post('*/api/advertising/changes/preview', async ({ request }) => {
    const { edits } = (await request.json()) as { edits: AdsEdit[] };
    return gate() ?? HttpResponse.json(previewOf(edits));
  }),
  http.post('*/api/advertising/changes', async ({ request }) => {
    const no = gate();
    if (no) return no;
    const { edits, confirmed } = (await request.json()) as {
      edits: AdsEdit[];
      confirmed?: boolean;
    };
    const seen = previewOf(edits);
    if (seen.items.some((i) => i.problem !== null)) return problem(409, 'edit_refused');
    if (seen.confirm.length > 0 && confirmed !== true) return problem(409, 'confirmation_required');
    const batch_id = crypto.randomUUID();
    const at = new Date().toISOString();
    for (const e of edits) {
      const x = look(e);
      if (!x.campaign) continue;
      const id = crypto.randomUUID();
      changes.push({
        id,
        batch_id,
        profile_id: x.campaign.profile.id,
        company_id: x.campaign.profile.company_id,
        kind: e.kind,
        label: x.label,
        campaign: { id: x.campaign.id, name: x.campaign.name },
        old_value: x.old,
        new_value: x.next,
        state: 'waiting',
        problem: null,
        by: { kind: 'user', name: currentSession().user.name },
        at,
        done_at: null,
      });
      queued.push({ id, edit: e, at: Date.now() });
    }
    return HttpResponse.json({ batch_id, queued: edits.length }, { status: 202 });
  }),
  http.get('*/api/advertising/changes', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const ps = mine(p).map((x) => x.id);
    const is = (k: string, v: string | undefined) => !p.get(k) || p.get(k) === v;
    return HttpResponse.json(
      page(
        changes
          .filter(
            (c) =>
              ps.includes(c.profile_id) &&
              is('campaign_id', c.campaign?.id) &&
              is('batch_id', c.batch_id) &&
              is('state', c.state) &&
              is('rule_id', c.by.kind === 'rule' ? c.by.rule_id : undefined),
          )
          .sort((a, b) => b.at.localeCompare(a.at)),
        p,
      ),
    );
  }),

  http.get('*/api/advertising/listings', ({ request }) => {
    const no = gate();
    if (no) return no;
    const p = params(request);
    if (mine(p).length === 0) return notFound();
    const q = p.get('q')?.toLowerCase();
    return HttpResponse.json(
      page(
        skus
          .filter((s) => !s.bundle && (!q || `${s.sku} ${s.title}`.toLowerCase().includes(q)))
          .slice(0, 60)
          .map((s, i) => ({
            listing_id: uid(`ads_listing_${s.id}`),
            seller_sku: s.sku,
            asin: `B0EXAMPLE${String(i).padStart(2, '0')}`,
            title: s.title,
          })),
        p,
      ),
    );
  }),
  http.post('*/api/advertising/campaigns', async ({ request }) => {
    const no = gate();
    if (no) return no;
    const body = (await request.json()) as AdsNewCampaign;
    const profile = mine().find((p) => p.id === body.profile_id);
    if (!profile) return notFound();
    if (!profile.can_edit) return problem(409, 'edit_refused');
    const d = {
      id: crypto.randomUUID(),
      profile_id: profile.id,
      name: body.name,
      targeting: body.targeting,
      state: 'making' as const,
      step: 'campaign' as const,
      problem: null,
      switched_on: false,
      campaign_id: null,
      created_at: new Date().toISOString(),
      body,
      since: Date.now(),
      resumed: false,
    };
    drafts.push(d);
    return HttpResponse.json(draftView(d), { status: 202 });
  }),
  http.get('*/api/advertising/campaign-drafts', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const ps = mine(p).map((x) => x.id);
    return HttpResponse.json(
      page(
        drafts
          .filter((d) => d.state !== 'done' && ps.includes(d.profile_id))
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map(draftView),
        p,
      ),
    );
  }),
  http.get('*/api/advertising/campaign-drafts/:id', ({ params: path }) => {
    const no = gate();
    if (no) return no;
    settle();
    const d = drafts.find((x) => x.id === path.id);
    return d ? HttpResponse.json(draftView(d)) : notFound();
  }),
  http.post('*/api/advertising/campaign-drafts/:id/resume', ({ params: path }) => {
    const no = gate();
    if (no) return no;
    const d = drafts.find((x) => x.id === path.id);
    if (!d) return notFound();
    if (d.state !== 'stopped') return problem(409, 'conflict');
    Object.assign(d, { state: 'making', problem: null, since: Date.now(), resumed: true });
    return HttpResponse.json(draftView(d), { status: 202 });
  }),

  http.get('*/api/advertising/negative-suggestions', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const { ps, cs } = scope(p);
    const to = yesterday();
    const range = { from: addDays(to, 1 - settings.negative_days), to };
    const rows = termRows(cs, { ...range, before: range })
      .filter(
        (x) =>
          x.now.orders === 0 &&
          x.now.spend_pence >= settings.negative_min_spend_pence &&
          !negatives.some((n) => n.campaign === x.c && n.text === x.term),
      )
      .sort((a, b) => b.now.spend_pence - a.now.spend_pence)
      .map((x) => ({
        campaign: { id: x.c.id, name: x.c.name },
        ad_group: { id: x.g.id, name: x.g.name },
        term: x.term,
        metrics: withRatios(x.now),
        phrase_allowed: x.term.split(/\s+/).length <= 4,
      }));
    return HttpResponse.json({
      ...page(rows, p),
      range,
      min_spend_pence: settings.negative_min_spend_pence,
      freshness: freshest(ps),
    });
  }),
  http.get('*/api/advertising/settings', () => gate() ?? HttpResponse.json(settings)),
  http.put('*/api/advertising/settings', async ({ request }) => {
    const no = gate(true);
    if (no) return no;
    const { expected_version, ...b } = (await request.json()) as AdsSettingsInput;
    if (expected_version !== settings.version) return problem(409, 'version_conflict');
    settings = { ...b, version: settings.version + 1 };
    return HttpResponse.json(settings);
  }),
  http.post('*/api/advertising/reports/import', async ({ request }) => {
    const no = gate(true);
    if (no) return no;
    const b = (await request.json()) as AdsImport;
    if (!currentSession().companies.some((c) => c.id === b.company_id)) return notFound();
    if (profiles.some((p) => p.company_id === b.company_id && p.source === 'amazon'))
      return problem(409, 'ads_connected');
    return HttpResponse.json(importReport(b));
  }),

  http.get('*/api/advertising/rules', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const ps = mine(params(request)).map((p) => p.id);
    return HttpResponse.json({
      items: rules.filter((r) => ps.includes(r.profile_id)).sort((a, b) => a.position - b.position),
    });
  }),
  http.post('*/api/advertising/rules', async ({ request }) => {
    const no = gate(true);
    if (no) return no;
    const b = (await request.json()) as AdsRuleInput;
    const profile = mine().find((p) => p.id === b.profile_id);
    if (!profile) return notFound();
    const r: AdsRule = {
      ...b,
      id: crypto.randomUUID(),
      company_id: profile.company_id,
      position: rules.filter((x) => x.profile_id === profile.id).length + 1,
      on: false,
      version: 1,
      dry_run: null,
      next_run_at: null,
      last_run: null,
    };
    rules.push(r);
    return HttpResponse.json(r, { status: 201 });
  }),
  // Before /rules/:id: "order" is not a rule.
  http.put('*/api/advertising/rules/order', async ({ request }) => {
    const no = gate(true);
    if (no) return no;
    const b = (await request.json()) as { profile_id: string; rule_ids: string[] };
    const own = rules.filter((r) => r.profile_id === b.profile_id);
    if (own.length !== b.rule_ids.length || own.some((r) => !b.rule_ids.includes(r.id)))
      return problem(409, 'conflict');
    for (const r of own) r.position = b.rule_ids.indexOf(r.id) + 1;
    return HttpResponse.json({ items: own.sort((a, c) => a.position - c.position) });
  }),
  http.put('*/api/advertising/rules/:id', async ({ request, params: path }) => {
    const no = gate(true);
    if (no) return no;
    const r = ruleOf(path.id);
    if (!r) return notFound();
    const { expected_version, ...b } = (await request.json()) as AdsRuleFields & {
      expected_version: number;
    };
    if (expected_version !== r.version) return problem(409, 'version_conflict');
    Object.assign(r, b, { on: false, version: r.version + 1, dry_run: null, next_run_at: null });
    return HttpResponse.json(r);
  }),
  http.delete('*/api/advertising/rules/:id', ({ params: path }) => {
    const no = gate(true);
    if (no) return no;
    const r = ruleOf(path.id);
    if (!r) return notFound();
    rules = rules.filter((x) => x !== r);
    rules
      .filter((x) => x.profile_id === r.profile_id)
      .sort((a, b) => a.position - b.position)
      .forEach((x, i) => (x.position = i + 1));
    return new HttpResponse(null, { status: 204 });
  }),
  http.put('*/api/advertising/rules/:id/on', async ({ request, params: path }) => {
    const no = gate(true);
    if (no) return no;
    const r = ruleOf(path.id);
    if (!r) return notFound();
    const b = (await request.json()) as { on: boolean; expected_version: number };
    if (b.expected_version !== r.version) return problem(409, 'version_conflict');
    if (b.on && r.dry_run === null) return problem(409, 'dry_run_needed');
    r.on = b.on;
    r.next_run_at = b.on
      ? `${addDays(todayLondon(), 1)}T${r.schedule.kind === 'daily' ? r.schedule.time : '00:00'}:00.000Z`
      : null;
    return HttpResponse.json(r);
  }),
  http.post('*/api/advertising/rules/:id/dry-run', async ({ request, params: path }) => {
    const no = gate(true);
    if (no) return no;
    const r = ruleOf(path.id);
    if (!r) return notFound();
    const b = (await request.json()) as { expected_version: number };
    if (b.expected_version !== r.version) return problem(409, 'version_conflict');
    settle();
    const already = trying.find((t) => t.rule === r && t.done.run.rule_version === r.version);
    if (already)
      return HttpResponse.json(runs.find((x) => x.run.id === already.done.run.id)?.run, {
        status: 202,
      });
    const done = runOf(r, true, new Date().toISOString());
    const run: AdsRuleRun = {
      ...done.run,
      state: 'running',
      range: null,
      finished_at: null,
      changes: 0,
      items_checked: 0,
      items_matched: 0,
    };
    runs.push({ run, items: [] });
    trying.push({ at: Date.now() + TRY_MS, rule: r, done });
    return HttpResponse.json(run, { status: 202 });
  }),
  http.get('*/api/advertising/rule-runs', ({ request }) => {
    const no = gate();
    if (no) return no;
    settle();
    const p = params(request);
    const ps = mine(p).map((x) => x.id);
    const dry = p.get('dry');
    return HttpResponse.json(
      page(
        runs
          .map((x) => x.run)
          .filter(
            (x) =>
              rules.some((r) => r.id === x.rule_id && ps.includes(r.profile_id)) &&
              (!p.get('rule_id') || x.rule_id === p.get('rule_id')) &&
              (dry === null || String(x.dry) === dry),
          )
          .sort((a, b) => b.started_at.localeCompare(a.started_at)),
        p,
      ),
    );
  }),
  http.get('*/api/advertising/rule-runs/:id', ({ request, params: path }) => {
    const no = gate();
    if (no) return no;
    settle();
    const x = runs.find((r) => r.run.id === path.id);
    return x
      ? HttpResponse.json({ run: x.run, items: page(x.items, params(request)) })
      : notFound();
  }),
];
