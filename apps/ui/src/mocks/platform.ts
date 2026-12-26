/**
 * MSW mock of the platform console routes (T-0504, T-0505; PS-032, PS-033), for the T-0313
 * screens. It follows the contract in packages/contract/src/routes/platform.ts: counts, IDs,
 * names, statuses and dates only (PLAT-3); app secret values are taken and never returned (PLAT-4).
 * Synthetic data only.
 */
import type { components } from '@omnibridge/contract/client';
import { todayLondon } from '../lib/dates.ts';
import { HttpResponse, http } from 'msw/http';
import type {
  ApiUsage,
  AppSecretName,
  AppSecretStatus,
  ConsoleWorkspace,
  CredentialExpiry,
  DeadLetter,
  EbayBudget,
  EbayRateLimit,
  EbaySigningKey,
  EbayTermination,
  Maintenance,
  PlatformFlags,
  QueueOverview,
} from '../auth/api.ts';
import type { Incident } from '../auth/shapes.ts';
import { inConsoleMock, mockIncident, resetConsoleState, setMockIncident } from './consoleState.ts';

const DAY = 86_400_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const ymd = (offsetDays: number) => iso(offsetDays * DAY).slice(0, 10);

export const MOCK_WS = {
  demo: '7b0c2f0e-1d4a-4c1b-9a51-000000000001',
  second: '7b0c2f0e-1d4a-4c1b-9a51-000000000002',
  trial: '7b0c2f0e-1d4a-4c1b-9a51-000000000003',
  closed: '7b0c2f0e-1d4a-4c1b-9a51-000000000004',
} as const;
const ACCOUNT = {
  amazon: '5a1e9d3c-7f20-4e8a-b1c4-000000000011',
  ebay: '5a1e9d3c-7f20-4e8a-b1c4-000000000012',
  ads: '5a1e9d3c-7f20-4e8a-b1c4-000000000013',
} as const;

let workspaces: ConsoleWorkspace[] = [];
let flags: PlatformFlags = { public_signup: false, updated_at: null };
let maintenance: Maintenance = { maintenance: false, updated_at: null };
/** EBAY-11 (T-1503): at most one run. */
let termination: EbayTermination | null = null;

/** SAFE-3, as GET /connections shows it to workspace users. */
export const maintenanceMock = () => ({
  on: maintenance.maintenance,
  since: maintenance.maintenance ? maintenance.updated_at : null,
});
let deadLetters: DeadLetter[] = [];
let secrets: AppSecretStatus[] = [];
/** ADR-108 (5): when the eBay signing key was asked for; made at the next look. */
let signingKeyAsked: string | null = null;

// The console state the app's session code reads lives in consoleState.ts (no msw there).
export { enterConsoleMock, inConsoleMock, mockIncident } from './consoleState.ts';

function signingKey(state: 'waiting' | 'made'): EbaySigningKey {
  const row = secrets.find((s) => s.name === 'ebay.signing_key');
  const slot = (at: AppSecretStatus['current'] | undefined) =>
    at == null
      ? null
      : {
          set_at: at.set_at,
          expires_at: new Date(Date.parse(at.set_at) + 3 * 365 * DAY).toISOString(),
        };
  return {
    state: signingKeyAsked === null ? 'none' : state,
    requested_at: signingKeyAsked,
    error_code: null,
    current: slot(row?.current),
    next: slot(row?.next),
  };
}

/** Back to the seed (tests, and each page load in the mock-ups). */
export function resetPlatformMock(): void {
  resetConsoleState();
  flags = { public_signup: false, updated_at: null };
  maintenance = { maintenance: false, updated_at: null };
  termination = null;
  workspaces = [
    {
      id: MOCK_WS.demo,
      name: 'Demo workspace',
      status: 'active',
      status_changed_at: null,
      created_at: iso(-200 * DAY),
      modules: { website_connector: true, advertising: false },
      counts: {
        users: 6,
        channel_accounts: 5,
        companies: 3,
        open_invites: 0,
        orders_per_day: null,
      },
    },
    {
      id: MOCK_WS.second,
      name: 'Second demo workspace',
      status: 'active',
      status_changed_at: null,
      created_at: iso(-90 * DAY),
      modules: { website_connector: false, advertising: false },
      counts: {
        users: 2,
        channel_accounts: 1,
        companies: 1,
        open_invites: 0,
        orders_per_day: null,
      },
    },
    {
      id: MOCK_WS.trial,
      name: 'Trial workspace',
      status: 'suspended',
      status_changed_at: iso(-3 * DAY),
      created_at: iso(-40 * DAY),
      modules: { website_connector: false, advertising: false },
      counts: {
        users: 1,
        channel_accounts: 0,
        companies: 1,
        open_invites: 0,
        orders_per_day: null,
      },
    },
    {
      id: MOCK_WS.closed,
      name: 'Closed workspace',
      status: 'archived',
      status_changed_at: iso(-20 * DAY),
      created_at: iso(-300 * DAY),
      modules: { website_connector: false, advertising: false },
      counts: {
        users: 0,
        channel_accounts: 0,
        companies: 0,
        open_invites: 0,
        orders_per_day: null,
      },
    },
  ];
  deadLetters = [
    {
      id: 'c3f1a2b4-5d6e-4f70-8a9b-000000000021',
      type: 'notify.email',
      workspace_id: MOCK_WS.demo,
      attempt: 5,
      error_code: 'handler_failed',
      dead_lettered_at: iso(-2 * 3_600_000),
    },
    {
      id: 'c3f1a2b4-5d6e-4f70-8a9b-000000000022',
      type: 'deletion.run',
      workspace_id: MOCK_WS.second,
      attempt: 3,
      error_code: 'invalid_envelope',
      dead_lettered_at: iso(-26 * 3_600_000),
    },
  ];
  secrets = [
    { name: 'amazon.lwa_client_id', current: { set_at: iso(-60 * DAY) }, next: null },
    {
      name: 'amazon.lwa_client_secret',
      current: { set_at: iso(-170 * DAY) },
      next: { set_at: iso(-1 * DAY) },
    },
    { name: 'ads.client_id', current: { set_at: iso(-60 * DAY) }, next: null },
    { name: 'ads.client_secret', current: { set_at: iso(-60 * DAY) }, next: null },
    { name: 'ebay.client_id', current: null, next: null },
    { name: 'ebay.client_secret', current: null, next: null },
    { name: 'ebay.dev_id', current: null, next: null },
    { name: 'ebay.verification_token', current: null, next: null },
    { name: 'ebay.signing_key', current: null, next: null },
  ];
  signingKeyAsked = null;
}
resetPlatformMock();

const problem = (status: number, code: string, detail: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: '', status, code, detail },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );

/** The console's own gate (PLAT-1): no console session is 403 here. */
const gate = () => (inConsoleMock() ? undefined : problem(403, 'forbidden', 'not_in_console'));

const jobs = (): QueueOverview[] => [
  { type: 'notify.email', queued: 3, active: 1, failed: 0, dead_letter: count('notify.email') },
  { type: 'deletion.run', queued: 0, active: 0, failed: 1, dead_letter: count('deletion.run') },
  { type: 'platform.health-digest', queued: 0, active: 0, failed: 0, dead_letter: 0 },
  { type: 'workspace.close', queued: 0, active: 0, failed: 0, dead_letter: 0 },
];
const count = (type: string) => deadLetters.filter((d) => d.type === type).length;

function usage(from: string, to: string): ApiUsage[] {
  const rows: ApiUsage[] = [];
  for (let d = 0; d < 7; d++) {
    const day = ymd(-d);
    if (day < from || day > to) continue;
    rows.push(
      {
        workspace_id: MOCK_WS.demo,
        channel_account_id: ACCOUNT.ebay,
        provider: 'ebay',
        api: 'sell.fulfillment',
        day,
        calls: 1_800 + d * 310,
        cap: 5_000,
      },
      {
        workspace_id: MOCK_WS.demo,
        channel_account_id: ACCOUNT.amazon,
        provider: 'amazon',
        api: 'orders',
        day,
        calls: 640 + d * 25,
        cap: null,
      },
    );
  }
  return rows;
}

/** RL-5: today's rows, each stamped as its call is made; calls tick up between polls. */
function liveUsage() {
  const tick = Math.floor(Date.now() / 15_000) % 40;
  const items = usage(ymd(0), ymd(0)).map((u, i) => ({
    ...u,
    calls: u.calls + tick * (i + 1) * 3,
    updated_at: iso(-(i + 1) * 4_000),
  }));
  const budget: EbayBudget[] = [
    { api: 'sell.fulfillment', calls: 2_480_000 + tick * 900, cap: 5_000_000 },
    { api: 'sell.inventory', calls: 4_120_000 + tick * 700, cap: 5_000_000 },
  ].map((b) => ({
    ...b,
    day: ymd(0),
    non_urgent_limit: Math.floor(b.cap * 0.8),
    hard_limit: Math.floor(b.cap * 0.95),
  }));
  // EBAY-8: getRateLimits (the app, no account) and getUserRateLimits (per account), read hourly.
  const read = new Date(Date.now() - 23 * 60_000).toISOString();
  const reset = nextPacificMidnight();
  const limit = (
    account: string | null,
    api_context: string,
    api_name: string,
    resource: string,
    max: number,
    used: number,
  ): EbayRateLimit => ({
    channel_account_id: account,
    api_context,
    api_name,
    resource,
    limit: max,
    remaining: max - used,
    reset_at: reset,
    time_window_s: 86_400,
    read_at: read,
  });
  const ebay_rate_limits = [
    limit(null, 'sell', 'Inventory', 'sell.inventory', 5_000_000, 4_150_000),
    limit(null, 'sell', 'Fulfillment', 'sell.fulfillment', 5_000_000, 2_490_000),
    limit(null, 'developer', 'Analytics', 'developer.analytics', 10_000, 312),
    limit(ACCOUNT.ebay, 'tradingapi', 'TradingAPI', 'ReviseInventoryStatus', 5_000, 1_260),
    limit(ACCOUNT.ebay, 'sell', 'Fulfillment', 'sell.fulfillment', 100_000, 8_940),
  ];
  return { ebay_budget: budget, ebay_rate_limits, items };
}

/** eBay's day ends at midnight US Pacific: 08:00 UTC in winter (07:00 in summer, not modelled). */
function nextPacificMidnight(): string {
  const d = new Date();
  d.setUTCHours(8, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

function expiry(withinDays: number): CredentialExpiry[] {
  const rows: CredentialExpiry[] = [
    {
      workspace_id: MOCK_WS.demo,
      channel_account_id: ACCOUNT.ebay,
      kind: 'ebay.refresh_token',
      slot: 'current',
      expires_at: iso(12 * DAY),
    },
    {
      workspace_id: MOCK_WS.demo,
      channel_account_id: ACCOUNT.ads,
      kind: 'ads.refresh_token',
      slot: 'current',
      expires_at: iso(45 * DAY),
    },
  ];
  // App secrets have no workspace (PS-033): Amazon's LWA client secret, 180 days after set.
  const lwa = secrets.find((s) => s.name === 'amazon.lwa_client_secret');
  for (const slot of ['current', 'next'] as const) {
    const set = lwa?.[slot];
    if (set) {
      rows.push({
        workspace_id: null,
        channel_account_id: null,
        kind: 'amazon.lwa_client_secret',
        slot,
        expires_at: new Date(Date.parse(set.set_at) + 180 * DAY).toISOString(),
      });
    }
  }
  return rows
    .filter((r) => Date.parse(r.expires_at) <= Date.now() + withinDays * DAY)
    .sort((a, b) => a.expires_at.localeCompare(b.expires_at));
}

const MOVES = {
  suspend: { from: ['active'], to: 'suspended' },
  reactivate: { from: ['suspended'], to: 'active' },
  archive: { from: ['active', 'suspended'], to: 'archived' },
} as const;

function auditRows(): components['schemas']['PlatformAuditEvent'][] {
  const person = '6d4d7724-8bf5-4369-8437-f13f408bac20';
  const workspace = {
    id: MOCK_WS.demo,
    name: workspaces.find((w) => w.id === MOCK_WS.demo)?.name ?? null,
  };
  const samples: Pick<
    components['schemas']['PlatformAuditEvent'],
    'user_id' | 'workspace' | 'action' | 'details'
  >[] = [
    {
      user_id: null,
      workspace: null,
      action: 'operator.refused',
      details: { command: 'add', reason: 'already_operator' },
    },
    { user_id: person, workspace, action: 'workspace.suspended', details: { from: 'active' } },
    {
      user_id: person,
      workspace,
      action: 'workspace.module_changed',
      details: { module: 'advertising', enabled: false },
    },
    { user_id: person, workspace: null, action: 'platform.console_entered', details: {} },
    {
      user_id: person,
      workspace: null,
      action: 'platform.maintenance_changed',
      details: { enabled: true },
    },
    { user_id: person, workspace: null, action: 'platform.future_action', details: {} },
  ];
  return Array.from({ length: 58 }, (_, i) => {
    const row = samples[i % samples.length];
    if (!row) throw new Error('Missing audit sample');
    return {
      ...row,
      id: 'b3425b51-3abb-41fe-8bcb-' + String(i).padStart(12, '0'),
      at: iso(-i * 3600000),
      result: row.action === 'operator.refused' ? 'refused' : 'done',
    };
  });
}
export const platformHandlers = [
  http.get('*/api/platform/audit', ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const p = new URL(request.url).searchParams;
    const page = Number(p.get('page') ?? 1);
    const limit = Number(p.get('limit') ?? 50);
    const rows = auditRows().filter((e) => {
      const day = todayLondon(new Date(e.at));
      return (
        day >= (p.get('from') ?? '') &&
        day <= (p.get('to') ?? '9999-12-31') &&
        (!p.has('user_id') || e.user_id === p.get('user_id')) &&
        (!p.has('workspace_id') || e.workspace?.id === p.get('workspace_id')) &&
        (!p.has('result') || e.result === p.get('result')) &&
        (!p.has('action') || e.action === p.get('action'))
      );
    });
    return HttpResponse.json({
      items: rows.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total: rows.length,
      totalCapped: false,
    });
  }),

  http.get('*/api/platform/workspaces', () => gate() ?? HttpResponse.json({ items: workspaces })),

  // T-0326: setting up a client. The answers are the new ids only, as in the contract (PLAT-3).
  http.post('*/api/platform/workspaces', async ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const body = (await request.json()) as { name: string };
    const id = crypto.randomUUID();
    workspaces = [
      ...workspaces,
      {
        id,
        name: body.name.trim(),
        status: 'active',
        status_changed_at: null,
        created_at: new Date().toISOString(),
        modules: { website_connector: false, advertising: false },
        counts: {
          users: 0,
          channel_accounts: 0,
          companies: 0,
          open_invites: 0,
          orders_per_day: null,
        },
      },
    ];
    return HttpResponse.json({ id }, { status: 201 });
  }),
  http.post('*/api/platform/workspaces/:id/companies', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const ws = workspaces.find((w) => w.id === params.id);
    if (!ws) return problem(404, 'not_found', 'workspace');
    if (ws.status === 'archived') return problem(409, 'conflict', 'The workspace is archived');
    ws.counts = { ...ws.counts, companies: ws.counts.companies + 1 };
    return HttpResponse.json({ id: crypto.randomUUID() }, { status: 201 });
  }),
  http.post('*/api/platform/workspaces/:id/invites/revoke', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const ws = workspaces.find((w) => w.id === params.id);
    if (!ws) return problem(404, 'not_found', 'workspace');
    // Once there is an admin, the invites are theirs (PLAT-3).
    if (ws.counts.users > 0) return problem(409, 'conflict', '');
    const ended = ws.counts.open_invites;
    ws.counts = { ...ws.counts, open_invites: 0 };
    return HttpResponse.json({ ended });
  }),
  http.post('*/api/platform/workspaces/:id/invites', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const ws = workspaces.find((w) => w.id === params.id);
    if (!ws) return problem(404, 'not_found', 'workspace');
    if (ws.status === 'archived') return problem(409, 'conflict', 'The workspace is archived');
    // Only the first admin (TEN-7): the server gives no detail here.
    if (ws.counts.users > 0) return problem(409, 'conflict', '');
    ws.counts = { ...ws.counts, open_invites: ws.counts.open_invites + 1 };
    return HttpResponse.json({ id: crypto.randomUUID() }, { status: 201 });
  }),

  // One route per move: POST .../companies and .../invites are other routes.
  ...(Object.keys(MOVES) as Array<keyof typeof MOVES>).map((name) =>
    http.post(`*/api/platform/workspaces/:id/${name}`, ({ params }) => {
      const denied = gate();
      if (denied) return denied;
      const move = MOVES[name];
      const ws = workspaces.find((w) => w.id === params.id);
      if (!ws) return problem(404, 'not_found', 'workspace');
      if (!(move.from as readonly string[]).includes(ws.status)) {
        return problem(409, 'conflict', 'wrong_state');
      }
      ws.status = move.to;
      ws.status_changed_at = new Date().toISOString();
      if (move.to === 'archived') ws.counts = { ...ws.counts, users: 0, open_invites: 0 };
      return HttpResponse.json({ id: ws.id, status: ws.status }, { status: 202 });
    }),
  ),

  http.put('*/api/platform/workspaces/:id/modules', async ({ params, request }) => {
    const denied = gate();
    if (denied) return denied;
    const ws = workspaces.find((w) => w.id === params.id);
    if (!ws) return problem(404, 'not_found', 'workspace');
    if (ws.status === 'archived') return problem(409, 'conflict', 'archived');
    // As the server: only the modules named change.
    ws.modules = {
      ...ws.modules,
      ...((await request.json()) as Partial<ConsoleWorkspace['modules']>),
    };
    return HttpResponse.json(ws.modules);
  }),

  http.get('*/api/platform/flags', () => gate() ?? HttpResponse.json(flags)),
  http.put('*/api/platform/flags', async ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const body = (await request.json()) as { public_signup: boolean };
    flags = { public_signup: body.public_signup, updated_at: new Date().toISOString() };
    return HttpResponse.json(flags);
  }),

  http.get('*/api/platform/maintenance', () => gate() ?? HttpResponse.json(maintenance)),
  http.put('*/api/platform/maintenance', async ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const body = (await request.json()) as { maintenance: boolean };
    maintenance = { maintenance: body.maintenance, updated_at: new Date().toISOString() };
    return HttpResponse.json(maintenance);
  }),
  http.get('*/api/platform/ebay-termination', () => {
    const denied = gate();
    if (denied) return denied;
    // One account every 20 seconds after the start, so each state can be seen in the mock-ups.
    if (termination && termination.completed_at === null) {
      const elapsed = Date.now() - Date.parse(termination.started_at);
      const done = Math.min(termination.accounts_total, Math.floor(elapsed / 20_000));
      termination = {
        ...termination,
        accounts_done: done,
        records_deleted: done * 412,
        completed_at: done === termination.accounts_total ? new Date().toISOString() : null,
      };
    }
    return HttpResponse.json({ termination });
  }),
  http.post('*/api/platform/ebay-termination', async ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const body = (await request.json()) as { confirm?: unknown };
    if (body.confirm !== 'TERMINATE EBAY') return problem(400, 'validation', 'confirm');
    if (termination) return problem(409, 'conflict', 'The eBay termination was already started');
    const now = Date.now();
    termination = {
      id: '3f6b1c2a-0000-4000-8000-000000000901',
      started_at: new Date(now).toISOString(),
      deadline_at: new Date(now + 10 * DAY).toISOString(),
      completed_at: null,
      accounts_total: 3,
      accounts_done: 0,
      records_deleted: 0,
    };
    return HttpResponse.json({ termination }, { status: 202 });
  }),
  http.get('*/api/platform/ebay-termination/certificate', () => {
    const denied = gate();
    if (denied) return denied;
    if (!termination) return problem(404, 'not_found', 'No eBay termination was started');
    if (termination.completed_at === null) {
      return problem(409, 'conflict', 'The eBay termination has not completed yet');
    }
    const text = [
      'OmniBridge eBay termination certificate (synthetic mock)',
      `Run: ${termination.id}`,
      `Started: ${termination.started_at}`,
      `Completed: ${termination.completed_at}`,
      `Accounts: ${String(termination.accounts_total)}`,
      `Records deleted: ${String(termination.records_deleted)}`,
    ].join('\n');
    return new HttpResponse(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }),
  http.get('*/api/platform/api-usage/live', () => gate() ?? HttpResponse.json(liveUsage())),

  http.get('*/api/platform/jobs', () => gate() ?? HttpResponse.json({ items: jobs() })),
  http.get(
    '*/api/platform/jobs/dead-letters',
    () => gate() ?? HttpResponse.json({ items: deadLetters }),
  ),
  http.post('*/api/platform/jobs/:type/dead-letters/:id/redrive', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const hit = deadLetters.find((d) => d.id === params.id && d.type === params.type);
    if (!hit) return problem(404, 'not_found', 'dead_letter');
    deadLetters = deadLetters.filter((d) => d !== hit);
    return HttpResponse.json({ id: hit.id }, { status: 202 });
  }),

  http.get('*/api/platform/api-usage', ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const q = new URL(request.url).searchParams;
    return HttpResponse.json({ items: usage(q.get('from') ?? ymd(-6), q.get('to') ?? ymd(0)) });
  }),

  http.get('*/api/platform/credential-expiry', ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const days = Number(new URL(request.url).searchParams.get('within_days') ?? 30);
    return HttpResponse.json({ items: expiry(days) });
  }),

  http.get(
    '*/api/platform/health',
    () =>
      gate() ??
      HttpResponse.json({
        status: 'degraded',
        services: { web: 'ok', db_main: 'ok', pii_vault: 'ok', worker: 'error' },
        worker_heartbeat_at: iso(-4 * 60_000),
        queue: { queued: 3, dead_letter: deadLetters.length },
        version: 'mock',
      }),
  ),

  http.get(
    '*/api/platform/incident-banner',
    () => gate() ?? HttpResponse.json({ incident: mockIncident() }),
  ),
  http.put('*/api/platform/incident-banner', async ({ request }) => {
    const denied = gate();
    if (denied) return denied;
    const body = (await request.json()) as { message: string; severity: Incident['severity'] };
    const message = body.message.trim();
    if (message.length < 1 || message.length > 200 || message.includes('@')) {
      return HttpResponse.json(
        {
          type: 'about:blank',
          title: 'validation_failed',
          status: 422,
          code: 'validation_failed',
          errors: [{ path: 'message', message: 'No email addresses in the banner' }],
        },
        { status: 422 },
      );
    }
    const incident: Incident = {
      message,
      severity: body.severity,
      set_at: new Date().toISOString(),
    };
    setMockIncident(incident);
    return HttpResponse.json({ incident });
  }),
  http.delete('*/api/platform/incident-banner', () => {
    const denied = gate();
    if (denied) return denied;
    setMockIncident(null);
    return new HttpResponse(null, { status: 204 });
  }),

  // T-0324 (AMZ-2, AMZ-10): the LWA secret's dates follow its set-on date, 180 days, reminders on
  // days 150, 165 and 173.
  http.get('*/api/platform/amazon-app', () => {
    const lwa = secrets.find((x) => x.name === 'amazon.lwa_client_secret');
    const slot = (set: { set_at: string } | null | undefined) => {
      if (!set) return null;
      const at = (d: number) => new Date(Date.parse(set.set_at) + d * DAY).toISOString();
      return { set_at: set.set_at, expires_at: at(180), reminders_at: [at(150), at(165), at(173)] };
    };
    return (
      gate() ??
      HttpResponse.json({
        authorisations: { used: 21, limit: 25, warn_at: 20 },
        lwa_secret: { current: slot(lwa?.current), next: slot(lwa?.next) },
      })
    );
  }),
  http.get('*/api/platform/app-secrets', () => gate() ?? HttpResponse.json({ items: secrets })),
  http.put('*/api/platform/app-secrets/:name/:slot', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const row = secrets.find((s) => s.name === (params.name as AppSecretName));
    const slot = params.slot;
    if (!row || (slot !== 'current' && slot !== 'next')) {
      return problem(400, 'bad_request', 'unknown_secret');
    }
    // The value is read by the server and never stored or echoed by this mock.
    row[slot] = { set_at: new Date().toISOString() };
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('*/api/platform/ebay-signing-key', () => {
    const denied = gate();
    if (denied) return denied;
    const row = secrets.find((s) => s.name === 'ebay.signing_key');
    const waiting = signingKeyAsked !== null && row?.current == null;
    const body = signingKey(waiting ? 'waiting' : 'made');
    if (row && waiting) row.current = { set_at: new Date().toISOString() };
    return HttpResponse.json({ signing_key: body });
  }),
  http.post('*/api/platform/ebay-signing-key', () => {
    const denied = gate();
    if (denied) return denied;
    signingKeyAsked = new Date().toISOString();
    return HttpResponse.json({ signing_key: signingKey('waiting') }, { status: 202 });
  }),
  http.post('*/api/platform/app-secrets/:name/promote', ({ params }) => {
    const denied = gate();
    if (denied) return denied;
    const row = secrets.find((s) => s.name === (params.name as AppSecretName));
    if (!row) return problem(400, 'bad_request', 'unknown_secret');
    if (!row.next) return problem(409, 'conflict', 'no_next');
    row.current = row.next;
    row.next = null;
    return new HttpResponse(null, { status: 204 });
  }),
];
