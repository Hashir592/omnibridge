/**
 * MSW mock of the M07 Connections routes (T-0701, T-0702), for the T-0314 screens. It follows the
 * contract in packages/contract/src/routes/connections.ts. Until the server routes land, this is
 * what the SPA talks to; it is replaced route by route, not reshaped. Synthetic data only.
 */
import { HttpResponse, http } from 'msw/http';
import type {
  AmazonConnection,
  BulkAction,
  BulkPreview,
  Connection,
  ConnectionDetail,
  Provider,
} from '../auth/api.ts';
import type { AmazonAdsConnection } from '../routes/advertising/api.ts';
import { channelAccounts, newAccounts } from './data.ts';
import { maintenanceMock } from './platform.ts';
import { advertisingOn, channelOn, currentSession } from './session.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Order of precedence, as the server works it out: disconnected, needs_reauth, paused, error. */
function statusOf(c: Seed): Connection['status'] {
  if (c.disconnected) return 'disconnected';
  if (c.needsReauth) return 'needs_reauth';
  if (c.paused_at) return 'paused';
  if (c.lastError) return 'error';
  return 'active';
}

interface Seed {
  id: string;
  provider: Provider;
  display_name: string;
  company_id: string;
  usage: Connection['usage_today'];
  failures: number;
  lastSuccess: string | null;
  paused_at: string | null;
  needsReauth: string | null;
  lastError: { code: string; at: string } | null;
  disconnected: boolean;
  /** Amazon only (T-0324): the getAmazonConnection fields. */
  amazon?: AmazonConnection;
  /** Amazon Ads only (T-0333): the getAmazonAdsConnection fields. */
  ads?: AmazonAdsConnection;
}

const PROVIDER = { amazon: 'amazon', ebay: 'ebay', website: 'website' } as const;
const DAY = 24 * HOUR;

/** A synthetic seller ID per mock account; never a real one. */
const seller = (n: number) => `A1EXAMPLE${String(n).padStart(5, '0')}`;

function amazonOf(n: number, authorisedDaysAgo: number): AmazonConnection {
  return {
    selling_partner_id: seller(n),
    authorised_at: ago(authorisedDaysAgo * DAY),
    reauthorise_by: ago((authorisedDaysAgo - 330) * DAY),
    previous_token_until: null,
    uk_confirmed_at: ago((authorisedDaysAgo - 0.01) * DAY),
    deletion: null,
  };
}

const EMPTY_FRESH = {
  last_read_at: null,
  from: null,
  to: null,
  provisional_from: null,
  history: 'reading',
  late: false,
} as const;

/** One Ads consent: the UK profile in use, and a second one that may only be read. */
function adsOf(authorisedDaysAgo: number, picked: boolean): AmazonAdsConnection {
  const day = (n: number) => ago(n * DAY).slice(0, 10);
  return {
    authorised_at: ago(authorisedDaysAgo * DAY),
    consent_ends_at: ago((authorisedDaysAgo - 365) * DAY),
    warn_at: ago((authorisedDaysAgo - 335) * DAY),
    deletion: null,
    profiles_state: 'ready',
    profiles: [
      {
        amazon_profile_id: '1000200030004001',
        name: 'Northfield UK',
        can_edit: true,
        picked,
        amazon_account_id: 'ca_1',
        freshness: picked
          ? {
              last_read_at: ago(2.4 * HOUR),
              from: day(160),
              to: day(1),
              provisional_from: day(14),
              history: 'reading',
              late: false,
            }
          : null,
      },
      {
        amazon_profile_id: '1000200030004002',
        name: 'Northfield outlet UK',
        can_edit: false,
        picked: false,
        amazon_account_id: null,
        freshness: null,
      },
    ],
  };
}
const ADS_READ_MS = 4_000;
/** Amazon's list of profiles comes a few seconds after a consent. */
function readProfiles(s: Seed): void {
  if (!s.ads) return;
  const had = s.ads.profiles;
  const fresh: (typeof had)[number] = {
    amazon_profile_id: '1000200030004003',
    name: 'Northfield gifts UK',
    can_edit: true,
    picked: false,
    amazon_account_id: 'ca_1',
    freshness: null,
  };
  // Asked again, Amazon has one more: a profile that was made since.
  const profiles =
    had.length === 0
      ? adsOf(0, false).profiles
      : had.some((p) => p.amazon_profile_id === fresh.amazon_profile_id)
        ? had
        : [...had, fresh];
  s.ads = { ...s.ads, profiles_state: 'reading' };
  setTimeout(() => {
    if (s.ads) s.ads = { ...s.ads, profiles_state: 'ready', profiles };
  }, ADS_READ_MS);
}

let seeds: Seed[] = [];

export function resetConnectionsMock(): void {
  const base = (
    over: Partial<Seed> & Pick<Seed, 'id' | 'provider' | 'display_name' | 'company_id'>,
  ): Seed => ({
    usage: [],
    failures: 0,
    lastSuccess: ago(4 * MIN),
    paused_at: null,
    needsReauth: null,
    lastError: null,
    disconnected: false,
    ...over,
  });
  seeds = [
    ...[...channelAccounts, ...newAccounts].map((a) =>
      base({
        id: a.id,
        provider: PROVIDER[a.channel],
        display_name: a.name,
        company_id: a.companyId,
        ...(a.channel === 'amazon'
          ? { amazon: amazonOf(Number(a.id.replace(/\D/g, '')), 120) }
          : {}),
        usage:
          a.channel === 'ebay'
            ? [
                { api: 'sell.fulfillment', calls: 4_120, cap: 5_000 },
                { api: 'sell.inventory', calls: 1_310, cap: 5_000 },
              ]
            : a.channel === 'amazon'
              ? [{ api: 'orders', calls: 9_800, cap: null }]
              : [{ api: 'orders', calls: 312, cap: null }],
      }),
    ),
    base({
      id: 'ads_1',
      provider: 'amazon_ads',
      display_name: 'Amazon Ads · Northfield',
      company_id: 'co_1',
      lastSuccess: ago(52 * MIN),
      ads: adsOf(341, true),
    }),
    base({
      id: 'car_evri',
      provider: 'evri',
      display_name: 'Evri · Northfield',
      company_id: 'co_1',
      lastSuccess: ago(18 * MIN),
      usage: [{ api: 'labels', calls: 214, cap: null }],
    }),
    base({
      id: 'car_dpd',
      provider: 'dpd',
      display_name: 'DPD · Harbour',
      company_id: 'co_2',
      lastSuccess: ago(1.2 * HOUR),
      usage: [{ api: 'labels', calls: 41, cap: null }],
      lastError: { code: 'provider_unavailable', at: ago(20 * MIN) },
    }),
  ];
  const patch = (id: string, over: Partial<Seed>) => {
    seeds = seeds.map((s) => (s.id === id ? { ...s, ...over } : s));
  };
  patch('ca_3', {
    needsReauth: ago(26 * HOUR),
    failures: 3,
    lastSuccess: ago(26 * HOUR),
    lastError: { code: 'invalid_grant', at: ago(26 * HOUR) },
  });
  patch('ca_5', { paused_at: ago(3 * 24 * HOUR) });
  // T-0324: one Amazon account near its 330-day date, one revoked with the clock on day 4.
  for (const s of seeds.filter((x) => x.provider === 'amazon')) {
    if (s.id === 'ca_1') s.amazon = amazonOf(1, 315);
    if (s.id === 'ca_3' && s.amazon) {
      s.amazon = {
        ...s.amazon,
        deletion: {
          cause: 'revoked',
          started_at: ago(3 * DAY),
          delete_at: ago(-7 * DAY),
          deleted_at: null,
        },
      };
    }
  }
}
resetConnectionsMock();

/** T-0320: a carrier account connected through the Evri code flow joins the list. */
export function addCarrierConnection(
  c: Pick<Seed, 'id' | 'provider' | 'display_name' | 'company_id'>,
): Connection {
  const seed: Seed = {
    ...c,
    usage: [],
    failures: 0,
    lastSuccess: new Date().toISOString(),
    paused_at: null,
    needsReauth: null,
    lastError: null,
    disconnected: false,
  };
  seeds = [...seeds, seed];
  return toConnection(seed);
}

/** T-0319: disconnect any account (listings end, writes stop, history stays). Null if unknown. */
export function disconnectConnection(
  id: string,
): { connection: Connection; first: boolean } | null {
  const s = seeds.find((x) => x.id === id);
  if (!s) return null;
  const first = !s.disconnected;
  s.disconnected = true;
  // AMZ-13: Disconnect starts Amazon's 10-day deletion clock.
  if (s.amazon && first && !s.amazon.deletion) {
    const now = Date.now();
    s.amazon = {
      ...s.amazon,
      deletion: {
        cause: 'disconnected',
        started_at: new Date(now).toISOString(),
        delete_at: new Date(now + 10 * DAY).toISOString(),
        deleted_at: null,
      },
    };
  }
  if (s.ads && first)
    s.ads = {
      ...s.ads,
      deletion: {
        cause: 'disconnected',
        started_at: s.ads.deletion?.started_at ?? new Date().toISOString(),
        delete_at: s.ads.deletion?.delete_at ?? ago(-10 * DAY),
        deleted_at: null,
      },
    };
  return { connection: toConnection(s), first };
}

/** The provider and company of an account the admin can see, for the website mock. */
export function connectionSeed(
  id: string,
): Pick<Seed, 'id' | 'provider' | 'company_id' | 'display_name'> | null {
  const s = inScope()?.find((x) => x.id === id);
  return s
    ? { id: s.id, provider: s.provider, company_id: s.company_id, display_name: s.display_name }
    : null;
}

/** T-0320: an Evri account re-authorised with a fresh code is active again. */
export function reauthoriseCarrier(id: string): Connection | null {
  const s = seeds.find((x) => x.id === id);
  if (!s) return null;
  s.needsReauth = null;
  s.failures = 0;
  s.lastError = null;
  s.lastSuccess = new Date().toISOString();
  return toConnection(s);
}

/** The carrier accounts in the mock, with their status, for the shipping mock. */
export function carrierSeeds(): Array<
  Pick<Seed, 'id' | 'provider' | 'display_name' | 'company_id'> & { status: Connection['status'] }
> {
  return seeds
    .filter((x) => x.provider === 'evri' || x.provider === 'dpd')
    .map((x) => ({
      id: x.id,
      provider: x.provider,
      display_name: x.display_name,
      company_id: x.company_id,
      status: statusOf(x),
    }));
}

function toConnection(s: Seed): Connection {
  return {
    id: s.id,
    provider: s.provider,
    display_name: s.display_name,
    company_id: s.company_id,
    status: statusOf(s),
    last_success_at: s.lastSuccess,
    last_token_refresh_at: s.provider === 'evri' || s.provider === 'dpd' ? null : ago(38 * MIN),
    consecutive_auth_failures: s.failures,
    usage_today: s.usage,
    kill_switch: { paused: s.paused_at !== null, paused_at: s.paused_at },
    ebay_sign_in: null,
  };
}

function toDetail(s: Seed): ConnectionDetail {
  const oauth = s.provider === 'amazon' || s.provider === 'amazon_ads' || s.provider === 'ebay';
  return {
    ...toConnection(s),
    needs_reauth_at: s.needsReauth,
    last_error: s.lastError,
    streams:
      s.provider === 'evri' || s.provider === 'dpd'
        ? []
        : [
            { stream: 'orders', cursor_at: ago(6 * MIN), last_success_at: s.lastSuccess },
            { stream: 'listings', cursor_at: ago(2 * HOUR), last_success_at: ago(2 * HOUR) },
          ],
    credentials: oauth
      ? [
          {
            kind: `${s.provider === 'amazon_ads' ? 'ads' : s.provider}.refresh_token`,
            slot: 'current',
            expires_at: s.provider === 'ebay' ? ago(-12 * 24 * HOUR) : null,
          },
        ]
      : [{ kind: `${s.provider}.api_key`, slot: 'current', expires_at: null }],
  };
}

const problem = (status: number, code: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: code, status, code },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );

/** Admins only (the Connections tab), and only the companies in the user's scope. */
function inScope(): Seed[] | null {
  const s = currentSession();
  if (!s.user.isAdmin) return null;
  const allowed = new Set(s.companies.map((c) => c.id));
  // A sales channel the workspace has switched off has no accounts to show (mock personas).
  const on = (p: Provider) =>
    p === 'amazon' || p === 'ebay' || p === 'website' ? channelOn(p) : true;
  return seeds.filter((x) => allowed.has(x.company_id) && on(x.provider));
}

const adsSeed = (id: unknown) =>
  advertisingOn() ? inScope()?.find((x) => x.id === id) : undefined;

/** Bulk preview tokens: single use, 10 minutes, this user only (SAFE-1). */
const tokens = new Map<
  string,
  { action: BulkAction; ids: string[]; expires: number; used: boolean }
>();

export const connectionHandlers = [
  http.get('*/api/connections', () => {
    const list = inScope();
    if (!list) return problem(403, 'forbidden');
    return HttpResponse.json({ items: list.map(toConnection), maintenance: maintenanceMock() });
  }),
  http.get('*/api/connections/:id', ({ params }) => {
    const s = inScope()?.find((x) => x.id === params.id);
    return s ? HttpResponse.json(toDetail(s)) : problem(404, 'not_found');
  }),
  http.get('*/api/connections/:id/amazon', ({ params }) => {
    const s = inScope()?.find((x) => x.id === params.id);
    return s?.amazon ? HttpResponse.json(s.amazon) : problem(404, 'not_found');
  }),
  // AMZ-6: the mock "Amazon" agrees at once. The name "limit" shows the 409; "taken" shows the
  // already_connected return (AMZ-7); "mismatch" shows the first check's seller mismatch.
  http.post('*/api/connections/amazon', async ({ request }) => {
    if (!inScope()) return problem(403, 'forbidden');
    const body = (await request.json()) as { company_id: string; display_name: string };
    const name = body.display_name.trim();
    if (name === '' || name.length > 100) return problem(400, 'validation_failed');
    if (/limit/i.test(name)) return problem(409, 'amazon_auth_limit');
    if (/taken/i.test(name)) {
      return HttpResponse.json({
        redirect_url: `${location.origin}/connections?error=already_connected`,
      });
    }
    const id = `ca_amz_${String(seeds.length + 1)}`;
    const mismatch = /mismatch/i.test(name);
    seeds = [
      ...seeds,
      {
        id,
        provider: 'amazon',
        display_name: name,
        company_id: body.company_id,
        usage: [],
        failures: 0,
        lastSuccess: null,
        paused_at: null,
        needsReauth: mismatch ? new Date().toISOString() : null,
        lastError: mismatch
          ? { code: 'amazon.seller_mismatch', at: new Date().toISOString() }
          : null,
        disconnected: false,
        amazon: {
          ...amazonOf(seeds.length + 1, 0),
          uk_confirmed_at: null,
          ...(mismatch ? { selling_partner_id: null } : {}),
        },
      },
    ];
    // The first check confirms Amazon UK a few seconds later.
    if (!mismatch) {
      setTimeout(() => {
        const s = seeds.find((x) => x.id === id);
        if (s?.amazon) s.amazon = { ...s.amazon, uk_confirmed_at: new Date().toISOString() };
      }, 8_000);
    }
    return HttpResponse.json({ redirect_url: `${location.origin}/connections?connected=${id}` });
  }),
  // ADS-2: the mock "Amazon" agrees at once and lists the profiles a few seconds later.
  http.post('*/api/connections/amazon-ads', async ({ request }) => {
    if (!advertisingOn()) return problem(404, 'not_found');
    if (!inScope()) return problem(403, 'forbidden');
    const body = (await request.json()) as { company_id: string; display_name: string };
    const id = `ads_${String(seeds.length + 1)}`;
    const s: Seed = {
      id,
      provider: 'amazon_ads',
      display_name: body.display_name.trim(),
      company_id: body.company_id,
      usage: [],
      failures: 0,
      lastSuccess: null,
      paused_at: null,
      needsReauth: null,
      lastError: null,
      disconnected: false,
      ads: { ...adsOf(0, false), profiles: [] },
    };
    seeds = [...seeds, s];
    readProfiles(s);
    return HttpResponse.json({ redirect_url: `${location.origin}/connections?connected=${id}` });
  }),
  http.get('*/api/connections/:id/amazon-ads', ({ params }) => {
    const s = adsSeed(params.id);
    return s?.ads ? HttpResponse.json(s.ads) : problem(404, 'not_found');
  }),
  http.post('*/api/connections/:id/amazon-ads/profiles/refresh', ({ params }) => {
    const s = adsSeed(params.id);
    if (!s?.ads) return problem(404, 'not_found');
    readProfiles(s);
    return HttpResponse.json(s.ads, { status: 202 });
  }),
  http.put('*/api/connections/:id/amazon-ads/profiles', async ({ params, request }) => {
    const s = adsSeed(params.id);
    if (!s?.ads) return problem(404, 'not_found');
    const b = (await request.json()) as {
      profiles: Array<{ amazon_profile_id: string; amazon_account_id: string | null }>;
      delete_removed?: boolean;
    };
    const kept = (id: string) => b.profiles.find((p) => p.amazon_profile_id === id);
    if (
      s.ads.profiles.some((p) => p.picked && !kept(p.amazon_profile_id)) &&
      b.delete_removed !== true
    )
      return problem(409, 'confirmation_required');
    s.ads = {
      ...s.ads,
      profiles: s.ads.profiles.map((p) => {
        const k = kept(p.amazon_profile_id);
        return {
          ...p,
          picked: k !== undefined,
          amazon_account_id: k ? k.amazon_account_id : p.amazon_account_id,
          freshness: k ? (p.freshness ?? EMPTY_FRESH) : null,
        };
      }),
    };
    return HttpResponse.json(s.ads);
  }),
  http.put('*/api/connections/:id/kill-switch', async ({ params, request }) => {
    const s = inScope()?.find((x) => x.id === params.id);
    if (!s) return problem(404, 'not_found');
    const { paused } = (await request.json()) as { paused: boolean };
    s.paused_at = paused ? (s.paused_at ?? new Date().toISOString()) : null;
    return HttpResponse.json(toConnection(s));
  }),
  http.post('*/api/connections/:id/authorise', ({ params }) => {
    const s = inScope()?.find((x) => x.id === params.id);
    if (!s) return problem(404, 'not_found');
    if (!['amazon', 'amazon_ads', 'ebay'].includes(s.provider))
      return problem(409, 'api_key_provider');
    // An Ads account that was disconnected is connected again as a new one.
    if (s.ads?.deletion?.cause === 'disconnected') return problem(409, 'conflict');
    if (s.ads) s.ads = { ...adsOf(0, true), profiles: s.ads.profiles };
    // The mock "provider" says yes at once and sends the browser back, as the callback would.
    s.needsReauth = null;
    s.failures = 0;
    s.lastError = null;
    s.disconnected = false;
    s.lastSuccess = new Date().toISOString();
    // AMZ-13: re-authorising stops the clock; AMZ-8 keeps the old token 7 days.
    if (s.amazon) {
      const now = Date.now();
      s.amazon = {
        ...s.amazon,
        selling_partner_id: s.amazon.selling_partner_id ?? seller(seeds.indexOf(s) + 1),
        authorised_at: new Date(now).toISOString(),
        reauthorise_by: new Date(now + 330 * DAY).toISOString(),
        previous_token_until: new Date(now + 7 * DAY).toISOString(),
        deletion: null,
      };
    }
    return HttpResponse.json({
      redirect_url: `${location.origin}/connections?connected=${encodeURIComponent(s.id)}`,
    });
  }),
  http.post('*/api/bulk-writes/preview', async ({ request }) => {
    const body = (await request.json()) as { action: BulkAction; channel_account_ids: string[] };
    const ids = body.channel_account_ids;
    if (ids.length < 2 || ids.length > 100) return problem(422, 'validation_failed');
    const allowed = new Set(currentSession().companies.map((c) => c.id));
    const accounts = ids.map((id) => seeds.find((s) => s.id === id));
    if (accounts.some((a) => !a || !allowed.has(a.company_id))) return problem(404, 'not_found');
    const token = `bulk_${crypto.randomUUID().replaceAll('-', '')}`;
    const expires = Date.now() + 10 * MIN;
    tokens.set(token, { action: body.action, ids, expires, used: false });
    const preview: BulkPreview = {
      token,
      expires_at: new Date(expires).toISOString(),
      action: body.action,
      accounts: accounts.flatMap((a) =>
        a
          ? [
              {
                id: a.id,
                provider: a.provider,
                display_name: a.display_name,
                company_id: a.company_id,
                paused: a.paused_at !== null,
              },
            ]
          : [],
      ),
    };
    return HttpResponse.json(preview);
  }),
  http.post('*/api/bulk-writes/confirm', async ({ request }) => {
    const { token } = (await request.json()) as { token: string };
    const t = tokens.get(token);
    if (!t) return problem(404, 'not_found');
    if (t.used || t.expires < Date.now()) return problem(409, 'token_spent');
    t.used = true;
    const queued = t.ids.filter((id) => !seeds.find((s) => s.id === id)?.paused_at).length;
    return HttpResponse.json(
      { action: t.action, account_count: t.ids.length, queued },
      { status: 202 },
    );
  }),
];
