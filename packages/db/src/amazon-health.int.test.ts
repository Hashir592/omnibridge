import { randomUUID } from 'node:crypto';
import { AMAZON_HEALTH_DEFAULTS, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmazonHealthRepository, type AmazonHealthFigures } from './amazon-health.ts';
import { AmazonAccountRepository } from './amazon.ts';
import { ChannelAccountRepository } from './channel-accounts.ts';
import { CompanyRepository } from './companies.ts';
import { migrateMain } from './migrate.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { Tenancy } from './tenant.ts';
import { WorkspaceRepository } from './workspaces.ts';

const NOW = new Date('2026-12-20T09:00:00.000Z');
const DAY = '2026-12-20';
const at = { day: DAY, now: NOW };

const figures = (lsr: number): AmazonHealthFigures => {
  const m = { value: 1, from: '2026-11-20', to: '2026-12-19' };
  return {
    status: 'normal',
    rating: 'good',
    metrics: {
      order_defect_rate: m,
      late_shipment_rate: { ...m, value: lsr },
      cancel_rate: m,
      valid_tracking_rate: m,
      policy_violations: { value: 0, from: null, to: null },
    },
  };
};
const rated = (n: number, stars: number, leftOn: string, comment: string | null = null) => ({
  orderId: `026-0000000-${String(n).padStart(7, '0')}`,
  stars,
  leftOn,
  comment,
});

describe('Amazon health and feedback in db-main (HLT-1, HLT-6, CS-4, TEN-1)', () => {
  let cluster: RoleCluster;
  let worker: MainDbHandle;
  let app: MainDbHandle;
  let work: AmazonHealthRepository;
  let web: AmazonHealthRepository;

  /** A workspace with one Amazon account in each of two companies. */
  const world = async () => {
    const workspaceId = randomUUID();
    const tenancy = new Tenancy(worker.db);
    const run = <T>(fn: (c: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId }, fn);
    await tenancy.run({ workspaceId, companyIds: [] }, (c) =>
      new WorkspaceRepository(worker.db).create(c, { name: 'Health test' }),
    );
    const accounts = [];
    for (const name of ['One', 'Two']) {
      const companyId = await run((c) =>
        new CompanyRepository(worker.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
        }),
      );
      const channelAccountId = await run((c) =>
        new ChannelAccountRepository(worker.db).create(c, {
          companyId,
          provider: 'amazon',
          displayName: `Amazon ${name}`,
        }),
      );
      const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
      await run((c) =>
        new AmazonAccountRepository(worker.db).authorise(
          c,
          { channelAccountId, companyId, sellingPartnerId },
          NOW,
        ),
      );
      accounts.push({ channelAccountId, companyId });
    }
    const [one, two] = accounts;
    if (one === undefined || two === undefined) throw new Error('no accounts');
    const asUser = <T>(companyIds: string[], fn: (c: TenantContext) => Promise<T>) =>
      new Tenancy(app.db).run({ workspaceId, companyIds }, fn);
    return { run, asUser, one, two };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
    work = new AmazonHealthRepository(worker.db);
    web = new AmazonHealthRepository(app.db);
  }, 300_000);

  afterAll(async () => {
    await app.db.destroy();
    await worker.db.destroy();
    await cluster.container.stop();
  });

  it('[HLT-1][HLT-4] each reading answers the one before it; the card shows the newest', async () => {
    const w = await world();
    const store = (day: string, lsr: number) =>
      w.run((c) => work.storeHealth(c, w.one, figures(lsr), { day, now: NOW, parserVersion: 1 }));
    expect(await store('2026-12-19', 1)).toBeUndefined();
    expect((await store('2026-12-20', 2))?.metrics.late_shipment_rate.value).toBe(1);
    expect((await store('2026-12-20', 3))?.metrics.late_shipment_rate.value).toBe(2);
    const cards = await w.asUser([w.one.companyId], (c) => web.cards(c, {}, DAY));
    expect(cards.map((c) => c.health?.metrics.late_shipment_rate.value)).toEqual([3]);
  });

  it('[HLT-5][HLT-4] a report’s position: asked for, read, failed, and read again', async () => {
    const w = await world();
    const id = w.one.channelAccountId;
    const position = () => w.run((c) => work.position(c, id, 'health'));
    expect(await position()).toEqual({
      reportId: null,
      askedAt: null,
      readAt: null,
      failedAt: null,
    });
    await w.run((c) => work.asked(c, w.one, 'health', 'R1', NOW));
    expect(await position()).toMatchObject({ reportId: 'R1', askedAt: NOW });
    await w.run((c) => work.finished(c, id, 'health', 'failed', NOW));
    expect(await position()).toMatchObject({ reportId: null, readAt: null, failedAt: NOW });
    await w.run((c) => work.asked(c, w.one, 'health', 'R2', NOW));
    await w.run((c) => work.finished(c, id, 'health', 'none', NOW));
    expect(await position()).toMatchObject({ reportId: null, readAt: null, failedAt: NOW });
    await w.run((c) => work.asked(c, w.one, 'health', 'R3', NOW));
    await w.run((c) => work.finished(c, id, 'health', 'read', NOW));
    expect(await position()).toMatchObject({ reportId: null, readAt: NOW, failedAt: null });
  });

  it('[CS-4] a second report changes a rating, adds the new, and drops what Amazon removed', async () => {
    const w = await world();
    const store = (rows: ReturnType<typeof rated>[]) =>
      w.run((c) => work.storeFeedback(c, w.one, rows, at));
    const list = () =>
      w.asUser([w.one.companyId], (c) => web.listFeedback(c, {}, { offset: 0, limit: 50 }, 100));
    const first = await store([
      rated(1, 2, '2026-10-01'),
      rated(2, 3, '2026-12-01', 'Late'),
      rated(3, 1, '2026-12-05'),
      rated(3, 1, '2026-12-05'),
      rated(4, 1, '2025-12-20'),
    ]);
    // The fourth is a year old: it is not kept.
    expect(first.rated.map((r) => r.stars).sort()).toEqual([1, 2, 3]);
    const again = await store([rated(2, 1, '2026-12-01', 'Late'), rated(5, 3, '2026-12-18')]);
    expect(again.rated.map((r) => r.stars).sort()).toEqual([1, 3]);
    // Order 3's is gone from the days the report covers. Order 1's is older than all of them.
    expect(again.removed).toHaveLength(1);
    const { items, total } = await list();
    expect(total).toBe(3);
    expect(items.map((f) => [f.orderRef.slice(-1), f.stars, f.leftOn, f.comment])).toEqual([
      ['5', 3, '2026-12-18', null],
      ['2', 1, '2026-12-01', 'Late'],
      ['1', 2, '2026-10-01', null],
    ]);
    // The same report once more: nothing is new.
    expect(await store([rated(2, 1, '2026-12-01', 'Late'), rated(5, 3, '2026-12-18')])).toEqual({
      rated: [],
      removed: [],
    });
    // An empty report removes nothing: it does not say which days it covers.
    expect((await store([])).removed).toEqual([]);
  });

  it('[HLT-6] counts for 30 days, 90 days and 12 months; without a 4 or 5 star rating, positive and the average are unknown', async () => {
    const w = await world();
    const rows = [rated(1, 3, '2026-12-19'), rated(2, 1, '2026-11-20'), rated(3, 2, '2026-09-20')];
    const feedback = async () =>
      (await w.asUser([w.one.companyId], (c) => web.cards(c, {}, DAY)))[0]?.feedback;
    await w.run((c) => work.storeFeedback(c, w.one, rows, at));
    expect(await feedback()).toMatchObject({
      average: null,
      count: 3,
      periods: {
        '30d': { positive: null, neutral: 1, negative: 0 },
        '90d': { positive: null, neutral: 1, negative: 1 },
        '12m': { positive: null, neutral: 1, negative: 2 },
      },
    });
    await w.run((c) => work.storeFeedback(c, w.one, [...rows, rated(4, 5, '2026-10-20')], at));
    expect(await feedback()).toMatchObject({
      average: 2.8,
      count: 4,
      periods: { '30d': { positive: 0 }, '90d': { positive: 1 }, '12m': { positive: 1 } },
    });
  });

  it('[TEN-1][HLT-1] a user sees the cards, feedback and counts of their own companies only', async () => {
    const w = await world();
    for (const account of [w.one, w.two]) {
      await w.run((c) => work.storeHealth(c, account, figures(1), { ...at, parserVersion: 1 }));
      await w.run((c) => work.storeFeedback(c, account, [rated(1, 1, '2026-12-01')], at));
    }
    const seen = (companyIds: string[], companyId?: string) =>
      w.asUser(companyIds, async (c) => {
        const cards = await web.cards(c, { companyId }, DAY);
        const list = await web.listFeedback(c, { companyId }, { offset: 0, limit: 50 }, 100);
        return [cards.map((k) => k.companyId), list.items.map((f) => f.companyId), list.total];
      });
    const { companyId: one } = w.one;
    const { companyId: two } = w.two;
    expect(await seen([one])).toEqual([[one], [one], 1]);
    expect(await seen([one], two)).toEqual([[], [], 0]);
    expect((await seen([one, two]))[2]).toBe(2);
    expect(await seen([one, two], two)).toEqual([[two], [two], 1]);
    const other = await world();
    expect(await other.asUser([one, two], (c) => web.cards(c, {}, DAY))).toEqual([]);
    // The app may not write a company it was not given.
    await expect(
      w.asUser([one], (c) => web.storeFeedback(c, w.two, [rated(9, 1, '2026-12-01')], at)),
    ).rejects.toThrow('row-level security');
  });

  it('[HLT-1] thresholds are the workspace’s own once changed; until then the defaults', async () => {
    const w = await world();
    expect(await w.run((c) => work.thresholds(c))).toEqual(AMAZON_HEALTH_DEFAULTS);
    const mine = { ...AMAZON_HEALTH_DEFAULTS, cancel_rate: { at_risk: 1, critical: 2 } };
    await w.asUser([w.one.companyId], (c) => web.putThresholds(c, mine, NOW));
    expect(await w.run((c) => work.thresholds(c))).toEqual(mine);
    const other = await world();
    expect(await other.run((c) => work.thresholds(c))).toEqual(AMAZON_HEALTH_DEFAULTS);
  });
});
