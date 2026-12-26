import { randomUUID } from 'node:crypto';
import { AMAZON_HEALTH_DEFAULTS, type TenantContext } from '@omnibridge/core';
import {
  AmazonAccountRepository,
  AmazonHealthRepository,
  AmazonReviewRepository,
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
import type { VaultClient } from '@omnibridge/vault-client';
import pg from 'pg';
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
  recovery: { leaving: number; on: string } | null;
}
interface Card {
  account_status: string | null;
  metrics: Metric[];
  updated_at: string | null;
  report_failed_at: string | null;
  feedback: {
    average_12m: number | null;
    periods: object[];
    recent: { comment: string | null; comment_removed: boolean }[];
  };
}

/** T-1802 on real PostgreSQL: the health card, its thresholds and the feedback list. */
describe('Amazon health and feedback routes (HLT-1, HLT-3, HLT-6, CS-4)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let health: AmazonHealthRepository;
  let server: ReturnType<typeof buildWebApp>;
  const journalled: { provider: string; feedbackId: string }[] = [];
  const W = { id: randomUUID(), admin: randomUUID(), company: '', ebay: '' };
  const account = { channelAccountId: '', companyId: '' };
  const headers = {
    ...sessionHeaders({ workspaceId: W.id, userId: W.admin, sessionId: `s-${W.admin}` }),
    origin: APP,
  };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const call = async (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) => {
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

  /** An Amazon order due on `due` and sent out on `sent`. */
  const order = async (ref: string, due: string, sent: string, over: { fba?: boolean } = {}) => {
    const id = randomUUID();
    await root.query(
      `INSERT INTO app.orders
         (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
          pii_subject, status, raw_status, placed_at, source_updated_at, tax_point_date,
          goods_pence, gross_pence, stock_moves, ship_by, dispatched_at, fba, created_at, updated_at)
       VALUES ($1, $2, $3, 'amazon', 'amazon', $4, $5::text, $5::text, 'dispatched', 'x', $6, $6,
               '2026-11-20', 100, 100, false, $6, $7, $8, now(), now())`,
      [
        W.id,
        id,
        W.company,
        account.channelAccountId,
        ref,
        `${due}T12:00:00Z`,
        `${sent}T12:00:00Z`,
        over.fba ?? false,
      ],
    );
    return id;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    health = new AmazonHealthRepository(db.db);
    server = buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      orders: {
        reads: new OrderReads(db.db),
        // The returns list reads no buyer.
        vault: new Proxy({} as VaultClient, {
          get: () => () => Promise.reject(new Error('a vault read')),
        }),
        audit: new AuditLog(db.db),
        refunds: { returnToStock: () => Promise.reject(new Error('no refund here')) },
      },
      amazonHealth: {
        health,
        reviews: new AmazonReviewRepository(db.db),
        reads: new OrderReads(db.db),
        audit: new AuditLog(db.db),
        feedbackCleared: (_ctx, cleared) => {
          journalled.push(cleared);
          return Promise.resolve();
        },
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
    await root.end();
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
    const shown = async () =>
      (await card()).feedback.recent.map((f) => [f.comment, f.comment_removed]);
    expect(await shown()).toEqual([
      ['Late', false],
      [null, false],
    ]);
    // An erasure request took the words (T-1806): the card says so, and so does the list.
    await root.query(
      `UPDATE app.amazon_feedback SET comment = NULL, text_removed_at = $1 WHERE comment = 'Late'`,
      [NOW],
    );
    expect(await shown()).toEqual([
      [null, true],
      [null, false],
    ]);
  });

  it('[HLT-7] an amber or red Late Shipment Rate says when our own late orders have left the window', async () => {
    const late = async () =>
      (await card()).metrics.find((x) => x.key === 'late_shipment_rate')?.recovery;
    // Amazon says 4.6% and we hold none of those orders.
    expect(await late()).toBeNull();
    await order('L-1', '2026-11-21', '2026-11-23');
    await order('L-2', '2026-11-22', '2026-11-24');
    await order('L-3', '2026-12-10', '2026-12-12');
    // In time, sent by Amazon, or due before the window: not counted.
    await order('L-4', '2026-11-21', '2026-11-20');
    await order('L-5', '2026-12-15', '2026-12-18', { fba: true });
    await order('L-6', '2026-11-19', '2026-11-25');
    // 4.6% on 3 orders: under 3.2% with 2 left, once the order of 21 November is out.
    expect(await late()).toEqual({ leaving: 1, on: '2026-12-22' });
    const others = (await card()).metrics.filter((x) => x.key !== 'late_shipment_rate');
    expect(others.map((x) => x.recovery)).toEqual([null, null, null, null]);
  });

  it('[ORD-7][FIN-1] returns: Amazon’s rows beside refunds, newest first, with the claim deadline as an Estimate', async () => {
    const orderId = await order('026-0000000-0000009', '2026-12-01', '2026-12-01');
    await root.query(
      `INSERT INTO app.refunds (workspace_id, id, company_id, order_id, external_refund_id, refunded_at,
                                tax_point_date, amount_pence, vat_pence, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 'R-1', '2026-12-15T10:00:00Z', '2026-12-15', 500, 83,
               now())`,
      [W.id, W.company, orderId],
    );
    const row = {
      orderId: '026-0000000-0000009',
      rma: 'RMA-1',
      requestedOn: '2026-12-18',
      status: 'Approved',
      reason: 'CR-DEFECTIVE',
      skus: ['SKU-1'],
      refundedPence: 0,
      aToZ: false,
    };
    const store = (rows: (typeof row)[]) => inW((c) => health.storeReturns(c, account, rows, at));
    // An order OmniBridge does not hold has no row to open.
    await store([row, { ...row, orderId: '026-0000000-0000099' }]);
    await inW(async (c) => {
      await health.asked(c, account, 'returns', 'R9', NOW);
      await health.finished(c, account.channelAccountId, 'returns', 'read', NOW);
    });
    await store([{ ...row, aToZ: true }]);
    const res = await call('GET', '/returns');
    expect(res.status).toBe(200);
    expect(res.body.items).toMatchObject([
      {
        kind: 'amazon_return',
        order_id: orderId,
        amount_pence: 0,
        skus: ['SKU-1'],
        reason: 'CR-DEFECTIVE',
        return_status: 'Approved',
        a_to_z: true,
        claim_deadline_estimate: '2026-12-22',
      },
      { kind: 'refund', order_id: orderId, amount_pence: 500, a_to_z: null, reason: null },
    ]);
    const older = await call('GET', '/returns?to=2026-12-16');
    expect((older.body.items as { kind: string }[]).map((r) => r.kind)).toEqual(['refund']);
  });

  it('[CS-5] review requests are off until an admin turns them on; the change is audited, the results listed', async () => {
    const url = '/customer-service/amazon/review-requests';
    const off = {
      channel_account_id: account.channelAccountId,
      company_id: W.company,
      enabled: false,
      excluded_skus: [],
      last_30_days: { sent: 0, not_eligible: 0, error: 0 },
    };
    expect((await call('GET', url)).body).toEqual({ accounts: [off], recent: [] });
    const body = { enabled: true, excluded_skus: ['SKU-9', 'SKU-9'] };
    const on = { ...off, enabled: true, excluded_skus: ['SKU-9'] };
    expect(await call('PUT', `${url}/${account.channelAccountId}`, body)).toMatchObject({
      status: 200,
      body: on,
    });
    const orderId = await order('026-0000000-0000010', '2026-12-01', '2026-12-01');
    await inW((c) =>
      new AmazonReviewRepository(db.db).looked(
        c,
        account.channelAccountId,
        orderId,
        'not_eligible',
        NOW,
      ),
    );
    expect((await call('GET', url)).body).toEqual({
      accounts: [{ ...on, last_30_days: { sent: 0, not_eligible: 1, error: 0 } }],
      recent: [
        {
          channel_account_id: account.channelAccountId,
          order_id: orderId,
          order_ref: '026-0000000-0000010',
          result: 'not_eligible',
          at: NOW.toISOString(),
        },
      ],
    });
    // Never an eBay account's, nor one that is not there.
    for (const id of [W.ebay, randomUUID()]) {
      expect((await call('PUT', `${url}/${id}`, body)).status).toBe(404);
    }
    const audit = await inW((c) =>
      new AuditLog(db.db).list(c, { action: 'review_requests.changed' }, { limit: 5 }),
    );
    expect(audit.items.map((i) => i.after)).toEqual([{ enabled: true, excluded_sku_count: 1 }]);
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

  it('[DEL-4][CS-4] an admin deletes the words of one feedback: gone for good, the stars stay, and a later report brings nothing back', async () => {
    const WORD = 'Zebrafinch';
    const report = [
      { leftOn: '2026-12-10', stars: 1, comment: `${WORD} broke`, orderId: '026-0000000-0000077' },
      { leftOn: '2026-12-09', stars: 5, comment: 'Lovely', orderId: '026-0000000-0000078' },
      { leftOn: '2026-12-08', stars: 4, comment: null, orderId: '026-0000000-0000079' },
    ];
    const store = () => inW((c) => health.storeFeedback(c, account, report, at));
    await store();
    const url = '/customer-service/amazon/feedback';
    const list = async () => {
      const items = (await call('GET', url)).body.items as {
        id: string;
        order_ref: string;
        stars: number;
        comment: string | null;
        comment_removed: boolean;
      }[];
      return new Map(items.map((f) => [f.order_ref.slice(-2), f]));
    };
    const id = (await list()).get('77')?.id ?? '';
    const done = await call('POST', `${url}/${id}/clear-text`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ id, stars: 1, comment: null, comment_removed: true });

    // Amazon still has it: the next report brings the words, and they stay out.
    await store();
    const after = await list();
    expect(after.get('77')).toMatchObject({ stars: 1, comment: null, comment_removed: true });
    expect(after.get('78')).toMatchObject({ comment: 'Lovely', comment_removed: false });
    expect((await call('GET', '/account-health/amazon')).text).not.toContain(WORD);
    const held = await root.query(
      `SELECT 1 FROM app.amazon_feedback f WHERE f::text LIKE '%' || $1 || '%'`,
      [WORD],
    );
    expect(held.rowCount).toBe(0);

    expect((await call('POST', `${url}/${id}/clear-text`)).status).toBe(200);
    const audit = await inW((c) =>
      new AuditLog(db.db).list(c, { action: 'feedback.text_cleared' }, { limit: 5 }),
    );
    expect(audit.items.map((i) => i.after)).toEqual([{ provider: 'amazon' }]);
    // The off-site journal learns it once, by its ID, so a restore clears it again.
    expect(journalled).toEqual([{ provider: 'amazon', feedbackId: id }]);
    expect(JSON.stringify(audit.items)).not.toContain(WORD);

    // A rating without words has nothing to delete, and is not marked; an unknown one is a 404.
    const silent = after.get('79')?.id ?? '';
    expect((await call('POST', `${url}/${silent}/clear-text`)).body).toMatchObject({
      comment_removed: false,
    });
    expect((await call('POST', `${url}/${randomUUID()}/clear-text`)).status).toBe(404);
  });

  it('[AT-22][HLT-3] no answer holds an eBay account or figure', async () => {
    for (const url of ['/account-health/amazon', '/customer-service/amazon/feedback']) {
      const { text } = await call('GET', url);
      expect(text).not.toContain(W.ebay);
      expect(text.toLowerCase()).not.toContain('ebay');
    }
  });
});
