import { randomUUID } from 'node:crypto';
import { AMAZON_HEALTH_DEFAULTS, type TenantContext } from '@omnibridge/core';
import {
  AmazonAccountRepository,
  AmazonHealthRepository,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  MembershipRepository,
  migrateMain,
  OrderReads,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';

const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const APP = 'https://app.omnibridge.test';
const NOW = new Date('2026-12-20T09:00:00.000Z');
const at = { day: '2026-12-20', now: NOW };
const range = { from: '2026-11-20', to: '2026-12-19' };

interface Metric {
  key: string;
  value: number | null;
  band: string | null;
}
interface Card {
  account_status: string | null;
  metrics: Metric[];
  updated_at: string | null;
  report_failed_at: string | null;
  feedback: { average_12m: number | null; periods: object[]; recent: { comment: string | null }[] };
}

/** T-1802 on real PostgreSQL: the health card, its thresholds and the feedback list. */
describe('Amazon health and feedback routes (HLT-1, HLT-3, HLT-6, CS-4)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let health: AmazonHealthRepository;
  let server: ReturnType<typeof buildWebApp>;
  const W = { id: randomUUID(), admin: randomUUID(), company: '', ebay: '' };
  const account = { channelAccountId: '', companyId: '' };
  const headers = {
    ...sessionHeaders({ workspaceId: W.id, userId: W.admin, sessionId: `s-${W.admin}` }),
    origin: APP,
  };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const call = async (method: 'GET' | 'PUT', url: string, payload?: object) => {
    const res = await server.inject({
      method,
      url: `/api${url}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>(), text: res.body };
  };
  const card = async () => {
    const res = await call('GET', '/account-health/amazon');
    expect(res.status).toBe(200);
    const [first] = res.body.accounts as Card[];
    if (first === undefined) throw new Error('no card');
    return first;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    health = new AmazonHealthRepository(db.db);
    server = buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      amazonHealth: {
        health,
        reads: new OrderReads(db.db),
        audit: new AuditLog(db.db),
        now: () => NOW,
      },
    });
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Health routes' });
      await new UserRepository(db.db).create(ctx, {
        id: W.admin,
        email: `${W.admin}@example.test`,
        name: 'Admin',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: W.admin, role: 'admin' });
    });
    W.company = await inW((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Health Ltd',
        tradingName: 'Health',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
    const create = (provider: 'amazon' | 'ebay') =>
      inW((c) =>
        new ChannelAccountRepository(db.db).create(c, {
          companyId: W.company,
          provider,
          displayName: provider,
        }),
      );
    W.ebay = await create('ebay');
    account.channelAccountId = await create('amazon');
    account.companyId = W.company;
    await inW((c) =>
      new AmazonAccountRepository(db.db).authorise(
        c,
        { ...account, sellingPartnerId: 'A1SYNTHETIC01' },
        NOW,
      ),
    );
  });

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
  });

  it('[HLT-1] before the first report the card is there and says nothing', async () => {
    expect(await card()).toMatchObject({
      account_status: null,
      metrics: [],
      updated_at: null,
      report_failed_at: null,
      feedback: { average_12m: null, recent: [] },
    });
  });

  it('[HLT-1][HLT-5][HLT-6] the card has the five metrics with their bands, the age and the feedback', async () => {
    const m = (value: number | null) => ({ value, ...range });
    await inW(async (c) => {
      await health.asked(c, account, 'health', 'R1', NOW);
      await health.storeHealth(
        c,
        account,
        {
          status: 'at_risk',
          rating: 'at_risk',
          metrics: {
            order_defect_rate: m(null),
            late_shipment_rate: m(4.6),
            cancel_rate: m(0.5),
            valid_tracking_rate: m(95.5),
            policy_violations: { value: 0, from: null, to: null },
          },
        },
        { ...at, parserVersion: 1 },
      );
      await health.finished(c, account.channelAccountId, 'health', 'failed', NOW);
      await health.storeFeedback(
        c,
        account,
        [
          { leftOn: '2026-12-18', stars: 2, comment: 'Late', orderId: '026-0000000-0000001' },
          { leftOn: '2026-12-01', stars: 3, comment: null, orderId: '026-0000000-0000002' },
        ],
        at,
      );
    });
    const c = await card();
    expect(c.metrics.map((x) => [x.key, x.value, x.band])).toEqual([
      ['order_defect_rate', null, null],
      ['late_shipment_rate', 4.6, 'critical'],
      ['cancel_rate', 0.5, 'good'],
      ['valid_tracking_rate', 95.5, 'at_risk'],
      ['policy_violations', 0, 'good'],
    ]);
    expect(c).toMatchObject({
      account_status: 'at_risk',
      updated_at: NOW.toISOString(),
      report_failed_at: NOW.toISOString(),
    });
    expect(c.feedback.periods[0]).toEqual({
      period: '30d',
      positive: null,
      neutral: 1,
      negative: 1,
    });
    expect(c.feedback.recent.map((f) => f.comment)).toEqual(['Late', null]);
  });

  it('[HLT-1] thresholds: the defaults, then the admin’s own; the bands follow and the change is audited', async () => {
    const url = '/account-health/amazon/thresholds';
    expect((await call('GET', url)).body).toEqual({
      thresholds: AMAZON_HEALTH_DEFAULTS,
      defaults: AMAZON_HEALTH_DEFAULTS,
    });
    const mine = { ...AMAZON_HEALTH_DEFAULTS, late_shipment_rate: { at_risk: 5, critical: 6 } };
    expect(await call('PUT', url, mine)).toMatchObject({ status: 200, body: mine });
    expect((await call('GET', url)).body.thresholds).toEqual(mine);
    expect((await card()).metrics.find((x) => x.key === 'late_shipment_rate')?.band).toBe('good');
    const bad = { ...mine, cancel_rate: { at_risk: 3, critical: 2 } };
    expect((await call('PUT', url, bad)).status).toBe(400);
    const audit = await inW((c) =>
      new AuditLog(db.db).list(c, { action: 'health.thresholds_changed' }, { limit: 5 }),
    );
    expect(audit.items[0]).toMatchObject({
      before: { late_shipment_rate: '3.2 / 4' },
      after: { late_shipment_rate: '5 / 6' },
    });
  });

  it('[CS-4] the feedback list: newest first, by rating and account; an unknown account or company is a 404', async () => {
    const list = (query: string) => call('GET', `/customer-service/amazon/feedback?${query}`);
    const refs = async (query: string) =>
      ((await list(query)).body.items as { order_ref: string }[]).map((f) => f.order_ref.slice(-1));
    expect(await refs('')).toEqual(['1', '2']);
    expect(await refs('rating=negative')).toEqual(['1']);
    expect(await refs('rating=neutral')).toEqual(['2']);
    expect(await refs('rating=positive')).toEqual([]);
    expect(await refs(`channel_account_id=${account.channelAccountId}`)).toEqual(['1', '2']);
    expect((await list(`channel_account_id=${randomUUID()}`)).status).toBe(404);
    expect((await list(`company_id=${randomUUID()}`)).status).toBe(404);
  });

  it('[AT-22][HLT-3] no answer holds an eBay account or figure', async () => {
    for (const url of ['/account-health/amazon', '/customer-service/amazon/feedback']) {
      const { text } = await call('GET', url);
      expect(text).not.toContain(W.ebay);
      expect(text.toLowerCase()).not.toContain('ebay');
    }
  });
});
