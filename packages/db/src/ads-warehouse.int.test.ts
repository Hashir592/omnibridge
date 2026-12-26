import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { addDays, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdsAccountRepository, AdsRefused, endAllAds } from './ads-accounts.ts';
import {
  AdsReportSlot,
  AdsWarehouse,
  type AdsDayRow,
  type AdsReport,
  type AdsStructure,
} from './ads-warehouse.ts';
import { AmazonAccountRepository } from './amazon.ts';
import { ChannelAccountRepository } from './channel-accounts.ts';
import { CompanyRepository } from './companies.ts';
import { OutboundWriteRepository } from './outbound.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { migrateMain } from './migrate.ts';
import { Tenancy } from './tenant.ts';
import { WorkspaceRepository } from './workspaces.ts';

/** What the restore runbook and the drill run on a restored db-main (invariant 10). */
const REPLAY = readFileSync(
  new URL('../../../infra/backup/apply-account-deletions.sql', import.meta.url),
  'utf8',
);
/** A Thursday, 09:00 in London. */
const NOW = new Date('2026-12-17T09:00:00.000Z');
const TODAY = '2026-12-17';
const YESTERDAY = '2026-12-16';
const MINUTE = 60_000;
const DAY = 86_400_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);

interface Seller {
  ws: string;
  ctx: TenantContext;
  company: string;
  account: string;
  profile: string;
  amazonProfile: string;
}

let next = 0;

/**
 * T-1901: the Ads accounts, the warehouse and the report queue on real PostgreSQL, as the worker's
 * role. ADS-4's limits hold for the whole platform: the queue tests use many workspaces.
 */
describe('Amazon Ads warehouse and report queue (ADS-2 to ADS-4)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let app: MainDbHandle;
  let owner: MainDbHandle;
  let tenancy: Tenancy;
  let ads: AdsAccountRepository;
  let warehouse: AdsWarehouse;

  const by = { actor: { kind: 'system' as const } };
  const inWs = <T>(ws: string, fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: ws }, fn);

  const company = async (ws: string) =>
    inWs(ws, (c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Ads Ltd',
        tradingName: 'Ads',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  const account = async (ws: string, companyId: string, at = NOW) =>
    inWs(ws, async (c) => {
      const id = await new ChannelAccountRepository(db.db).create(c, {
        companyId,
        provider: 'amazon_ads',
        displayName: 'Amazon Ads',
      });
      await ads.authorise(c, { channelAccountId: id, companyId }, at);
      return id;
    });
  const listed = (profileId: string, sellerId: string | null = null) => ({
    profileId,
    name: `Shop ${profileId}`,
    sellerId,
    advertiserAccountId: `acct-${profileId}`,
    canEdit: true,
  });
  /** A workspace with one Ads account and one picked profile. */
  const seller = async (at?: { ws: string; company: string }): Promise<Seller> => {
    const ws = at?.ws ?? randomUUID();
    if (at === undefined) {
      await tenancy.run({ workspaceId: ws, companyIds: [] }, (c) =>
        new WorkspaceRepository(db.db).create(c, { name: 'Ads test' }),
      );
    }
    const companyId = at?.company ?? (await company(ws));
    const id = await account(ws, companyId);
    next += 1;
    const amazonProfile = String(9_000_000_000 + next);
    const [profile = ''] = await inWs(ws, async (c) => {
      await ads.storeProfiles(c, { channelAccountId: id, companyId }, [listed(amazonProfile)], NOW);
      return (await pick(c, id, [amazonProfile])).added;
    });
    const ctx = { workspaceId: ws, companyIds: [companyId] };
    return { ws, ctx, company: companyId, account: id, profile, amazonProfile };
  };
  const pick = (c: TenantContext, id: string, profiles: string[], deleteRemoved = false) =>
    ads.setProfiles(
      c,
      by,
      {
        channelAccountId: id,
        profiles: profiles.map((p) => ({ amazonProfileId: p, amazonAccountId: null })),
        deleteRemoved,
      },
      NOW,
    );
  /** One line for every report: it has all a line can have. */
  const figures: AdsDayRow = {
    day: YESTERDAY,
    campaignId: '55',
    adGroupId: 'g1',
    targetId: 't1',
    targetText: 'mug',
    matchType: 'exact',
    searchTerm: 'blue mug',
    asin: 'B0MOCK0001',
    sellerSku: 'MUG-1',
    impressions: 100,
    clicks: 10,
    spendPence: 500,
    orders: 1,
    units: 1,
    salesPence: 2_500,
  };
  const structure: AdsStructure = {
    campaigns: [
      {
        id: '55',
        name: 'Mugs',
        adProduct: 'sponsored_products',
        targeting: 'manual',
        state: 'enabled',
        budget: { period: 'daily', pence: 1_000 },
        startDate: '2026-11-01',
        endDate: null,
        bidStrategy: 'fixed',
      },
    ],
    adGroups: [{ id: 'g1', campaignId: '55', name: 'G', state: 'enabled', defaultBidPence: 40 }],
    targets: [
      {
        id: 't1',
        campaignId: null,
        adGroupId: 'g1',
        negative: false,
        kind: 'keyword',
        text: 'mug',
        matchType: 'exact',
        state: 'enabled',
        bidPence: null,
      },
    ],
  };
  const slot = (perDay = 90) => new AdsReportSlot(db.db, { perDay });

  const row = (day: string, campaignId: string, spendPence: number): AdsDayRow => ({
    day,
    campaignId,
    adGroupId: null,
    targetId: null,
    targetText: null,
    matchType: null,
    searchTerm: null,
    asin: null,
    sellerSku: null,
    impressions: 100,
    clicks: 10,
    spendPence,
    orders: 1,
    units: 1,
    salesPence: spendPence * 5,
  });
  /** Claims, sends and stores the next report; undefined when there is none. */
  const readNext = async (
    at: Date,
    rows: (r: AdsReport) => AdsDayRow[] = () => [],
    today = TODAY,
  ): Promise<AdsReport | undefined> => {
    const claimed = await slot().claim(at);
    if (claimed === undefined) return undefined;
    return inWs(claimed.workspaceId, async (c) => {
      const r = await warehouse.report(c, claimed.reportId);
      if (r === undefined) throw new Error('claimed report is gone');
      expect(await slot().count(r, at)).toBe(true);
      await warehouse.asked(c, r.id, `R-${r.id}`, at);
      await warehouse.store(c, { ...r, amazonReportId: `R-${r.id}` }, rows(r), today, at);
      await slot().release(r.id);
      return r;
    });
  };
  const table = async (name: string, profile: string) =>
    (
      await root.query<Record<string, unknown>>(
        `SELECT to_jsonb(t) AS r FROM app.${name} t WHERE profile_id = $1 ORDER BY t::text`,
        [profile],
      )
    ).rows.map((r) => r.r);
  const coverage = async (profile: string) =>
    (
      await root.query(
        `SELECT dataset, from_day::text AS from, to_day::text AS to, history_done AS done
           FROM app.ads_coverage WHERE profile_id = $1 ORDER BY dataset`,
        [profile],
      )
    ).rows as { dataset: string; from: string; to: string; done: boolean }[];
  const waiting = async (profile: string) =>
    (
      await root.query(
        `SELECT kind, dataset, from_day::text AS from, to_day::text AS to, state
           FROM app.ads_reports WHERE profile_id = $1 ORDER BY kind, dataset, from_day`,
        [profile],
      )
    ).rows as { kind: string; dataset: string; from: string; to: string; state: string }[];

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
    owner = createMainDb({ ...cluster.connection('ob_owner'), max: 1 });
    tenancy = new Tenancy(db.db);
    ads = new AdsAccountRepository(db.db);
    warehouse = new AdsWarehouse(db.db);
  }, 300_000);

  beforeEach(async () => {
    // The queue is the platform's: each test starts with nothing waiting and a new day's count.
    await root.query('DELETE FROM app.ads_reports');
    await root.query(
      `UPDATE app.ads_report_slot SET day = '2000-01-01', sent = 0, refreshes = 0, holder = NULL,
              held_until = NULL, paused_until = NULL`,
    );
    await root.query(
      `UPDATE app.ads_accounts SET deletion_cause = 'disconnected', deletion_started_at = $1
        WHERE deletion_started_at IS NULL`,
      [NOW],
    );
  });

  afterAll(async () => {
    await Promise.all([root.end(), db.destroy(), app.destroy(), owner.destroy()]);
    await cluster.container.stop();
  });

  describe('profiles (ADS-2)', () => {
    it('[ADS-2] a picked profile is one company’s in the whole database, and the refusal says nothing about where', async () => {
      const mine = await seller();
      const other = await seller();
      await expect(
        inWs(other.ws, async (c) => {
          await ads.storeProfiles(
            c,
            { channelAccountId: other.account, companyId: other.company },
            [listed(other.amazonProfile), listed(mine.amazonProfile)],
            NOW,
          );
          await pick(c, other.account, [other.amazonProfile, mine.amazonProfile]);
        }),
      ).rejects.toEqual(new AdsRefused('already_connected'));
      // Another company of the same workspace is refused the same way.
      const second = await company(mine.ws);
      const again = await account(mine.ws, second);
      await expect(
        inWs(mine.ws, async (c) => {
          await ads.storeProfiles(
            c,
            { channelAccountId: again, companyId: second },
            [listed(mine.amazonProfile)],
            NOW,
          );
          await pick(c, again, [mine.amazonProfile]);
        }),
      ).rejects.toEqual(new AdsRefused('already_connected'));
    });

    it('[ADS-2] the seller account is suggested from the seller ID, and must be the same company’s', async () => {
      const s = await seller();
      const elsewhere = await company(s.ws);
      const amazon = async (companyId: string, sellerId: string) => {
        const id = await inWs(s.ws, (c) =>
          new ChannelAccountRepository(db.db).create(c, {
            companyId,
            provider: 'amazon',
            displayName: 'Shop',
          }),
        );
        await root.query(
          `INSERT INTO app.amazon_accounts (workspace_id, channel_account_id, company_id,
             selling_partner_id, authorised_at, created_at) VALUES ($1, $2, $3, $4, $5, $5)`,
          [s.ws, id, companyId, sellerId, NOW],
        );
        return id;
      };
      const [own, foreign] = [
        await amazon(s.company, `AOWN${String(next)}SELLER`),
        await amazon(elsewhere, `AOTHER${String(next)}SELLER`),
      ];
      await inWs(s.ws, async (c) => {
        await ads.storeProfiles(
          c,
          { channelAccountId: s.account, companyId: s.company },
          [
            listed(s.amazonProfile),
            listed('71', `AOWN${String(next)}SELLER`),
            listed('72', `AOTHER${String(next)}SELLER`),
          ],
          NOW,
        );
        const found = await ads.get(c, s.account, NOW);
        const suggested = found?.profiles.map((p) => [p.amazonProfileId, p.amazonAccountId]);
        expect(suggested).toContainEqual(['71', own]);
        expect(suggested).toContainEqual(['72', null]);
      });
      await expect(
        inWs(s.ws, (c) =>
          ads.setProfiles(
            c,
            by,
            {
              channelAccountId: s.account,
              profiles: [
                { amazonProfileId: s.amazonProfile, amazonAccountId: null },
                { amazonProfileId: '71', amazonAccountId: foreign },
              ],
              deleteRemoved: false,
            },
            NOW,
          ),
        ),
      ).rejects.toEqual(new AdsRefused('not_found'));
    });

    it('[ADS-2][DEL-1] a profile that is left out needs a yes, then loses its data at once; Amazon listing it no more changes nothing', async () => {
      const s = await seller();
      const neighbour = await seller({ ws: s.ws, company: s.company });
      await inWs(s.ws, async (c) => {
        await warehouse.queueRefresh(c, s.profile, TODAY, NOW);
        await warehouse.queueRefresh(c, neighbour.profile, TODAY, NOW);
      });
      for (let i = 0; i < 8; i += 1) {
        await readNext(NOW, (r) => (r.dataset === 'campaigns' ? [row(YESTERDAY, 'c1', 500)] : []));
      }
      await inWs(s.ws, (c) =>
        ads.storeProfiles(c, { channelAccountId: s.account, companyId: s.company }, [], NOW),
      );
      expect(await table('ads_campaign_days', s.profile)).toHaveLength(1);

      await expect(inWs(s.ws, (c) => pick(c, s.account, []))).rejects.toEqual(
        new AdsRefused('confirmation_required'),
      );
      const kept = await table('ads_campaign_days', neighbour.profile);
      await inWs(s.ws, (c) => pick(c, s.account, [], true));
      for (const name of ['ads_campaign_days', 'ads_campaigns', 'ads_coverage', 'ads_reports']) {
        expect(await table(name, s.profile)).toEqual([]);
      }
      expect(await table('ads_campaign_days', neighbour.profile)).toEqual(kept);
    });

    it('[ADS-2][AD-6] a profile belongs to the seller account with its seller ID, also one that is connected later', async () => {
      const amazon = new AmazonAccountRepository(db.db);
      const s = await seller();
      const sellerId = `ALINK${String(next)}SELLER`;
      const shop = await inWs(s.ws, async (c) => {
        await ads.storeProfiles(
          c,
          { channelAccountId: s.account, companyId: s.company },
          [listed(s.amazonProfile, sellerId)],
          NOW,
        );
        const id = await new ChannelAccountRepository(db.db).create(c, {
          companyId: s.company,
          provider: 'amazon',
          displayName: 'Shop',
        });
        await amazon.authorise(
          c,
          { channelAccountId: id, companyId: s.company, sellingPartnerId: sellerId },
          NOW,
        );
        return id;
      });
      const link = async () =>
        (await inWs(s.ws, (c) => ads.get(c, s.account, NOW)))?.profiles[0]?.amazonAccountId;
      // Its first call has not proved the seller yet.
      expect(await link()).toBeNull();
      expect(await inWs(s.ws, (c) => amazon.confirm(c, shop, NOW, NOW))).toBe(true);
      expect(await link()).toBe(shop);
      // Saved again without it, the seller ID still says whose it is.
      await inWs(s.ws, (c) => pick(c, s.account, [s.amazonProfile]));
      expect(await link()).toBe(shop);
    });

    it('[ADS-2][DEL-1] after Disconnect the same company connects anew and picks its profile: the old copy goes at once; nobody else’s does', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      for (let i = 0; i < 4; i += 1) {
        await readNext(NOW, (r) => (r.dataset === 'campaigns' ? [row(YESTERDAY, 'c1', 500)] : []));
      }
      const again = await account(s.ws, s.company);
      const take = () =>
        inWs(s.ws, async (c) => {
          await ads.storeProfiles(
            c,
            { channelAccountId: again, companyId: s.company },
            [listed(s.amazonProfile)],
            NOW,
          );
          return (await pick(c, again, [s.amazonProfile])).added;
        });
      await expect(take()).rejects.toEqual(new AdsRefused('already_connected'));
      // A lost consent is given again on the account itself.
      await inWs(s.ws, (c) => ads.startDeletion(c, s.account, 'revoked', NOW));
      await expect(take()).rejects.toEqual(new AdsRefused('already_connected'));
      await root.query(
        `UPDATE app.ads_accounts SET deletion_cause = 'disconnected' WHERE channel_account_id = $1`,
        [s.account],
      );
      // Another company still waits for day 10.
      const other = await company(s.ws);
      const foreign = await account(s.ws, other);
      await expect(
        inWs(s.ws, async (c) => {
          await ads.storeProfiles(
            c,
            { channelAccountId: foreign, companyId: other },
            [listed(s.amazonProfile)],
            NOW,
          );
          await pick(c, foreign, [s.amazonProfile]);
        }),
      ).rejects.toEqual(new AdsRefused('already_connected'));
      expect(await table('ads_campaign_days', s.profile)).toHaveLength(1);

      expect(await take()).toHaveLength(1);
      for (const name of ['ads_campaign_days', 'ads_campaigns', 'ads_coverage', 'ads_reports']) {
        expect(await table(name, s.profile), name).toEqual([]);
      }
      expect((await inWs(s.ws, (c) => ads.picked(c))).map((p) => p.channelAccountId)).toEqual([
        again,
      ]);
    });
  });

  describe('the report queue (ADS-4)', () => {
    it('[ADS-4] two workers and 30 sellers never run two reports at once nor pass the cap; the daily reports go before the backfill', async () => {
      const CAP = 130;
      const all: Seller[] = [];
      for (let i = 0; i < 30; i += 1) all.push(await seller());
      for (const s of all) {
        await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      }
      let clock = 0;
      let running = 0;
      let most = 0;
      const sent: AdsReport['kind'][] = [];
      const worker = async () => {
        let idle = 0;
        while (idle < 3) {
          const at = later((clock += 1));
          const claimed = await slot(CAP).claim(at);
          if (claimed === undefined) {
            idle += running === 0 ? 1 : 0;
            await new Promise((r) => setTimeout(r, 1));
            continue;
          }
          idle = 0;
          running += 1;
          most = Math.max(most, running);
          await inWs(claimed.workspaceId, async (c) => {
            const r = await warehouse.report(c, claimed.reportId);
            if (r === undefined) throw new Error('claimed report is gone');
            if (await slot(CAP).count(r, at)) sent.push(r.kind);
            await warehouse.asked(c, r.id, r.id, at);
            await warehouse.store(c, { ...r, amazonReportId: r.id }, [], TODAY, at);
          });
          running -= 1;
          await slot(CAP).release(claimed.reportId);
        }
      };
      await Promise.all([worker(), worker()]);
      expect(most).toBe(1);
      expect(sent).toHaveLength(CAP);
      // 30 sellers × 4 daily reports, then what is left of the day for older days.
      expect(sent.lastIndexOf('refresh')).toBe(119);
      expect(sent.slice(120)).toEqual(Array.from({ length: CAP - 120 }, () => 'history'));
      // The next UTC day has its own count.
      expect(await slot(CAP).claim(later(DAY))).toBeDefined();
    }, 120_000);

    it('[ADS-4] a send is refused at the cap, however the count got there, and a count is never given back', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      const claimed = await slot(2).claim(NOW);
      const r = { id: claimed?.reportId ?? '', kind: 'refresh' as const };
      expect([
        await slot(2).count(r, NOW),
        await slot(2).count(r, NOW),
        await slot(2).count(r, NOW),
      ]).toEqual([true, true, false]);
      await slot(2).release(r.id);
      expect(await slot(2).claim(NOW)).toBeUndefined();
      // Only the holder is counted.
      expect(await slot(90).count({ id: randomUUID(), kind: 'history' }, NOW)).toBe(false);
    });

    it('[ADS-4] a worker that died gives its place up after a while, and its report is asked for again', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      const first = await slot().claim(NOW);
      expect(await slot().claim(later(14 * MINUTE))).toBeUndefined();
      await slot().hold(first?.reportId ?? '', later(14 * MINUTE));
      expect(await slot().claim(later(28 * MINUTE))).toBeUndefined();
      expect(await slot().claim(later(30 * MINUTE))).toBeDefined();
      const reports = await waiting(s.profile);
      expect(reports.filter((r) => r.state === 'running')).toHaveLength(1);
      expect(reports).toHaveLength(4);
    });

    it('[ADS-4] a report whose job dies every time lets the others go first, and waits longer each time', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      const first = await slot().claim(NOW);
      const other = await slot().claim(later(20 * MINUTE));
      expect(other).toBeDefined();
      expect(other?.reportId).not.toBe(first?.reportId);
      const lost = async () =>
        (
          await root.query(
            `SELECT state, tries::integer AS tries, error, not_before AS "notBefore"
               FROM app.ads_reports WHERE id = $1`,
            [first?.reportId],
          )
        ).rows as unknown[];
      expect(await lost()).toEqual([
        { state: 'waiting', tries: 1, error: 'ads_job_lost', notBefore: later(30 * MINUTE) },
      ]);
      // Alone in the queue it still waits its turn: 10 minutes, then 20.
      await root.query('DELETE FROM app.ads_reports WHERE id <> $1', [first?.reportId]);
      await slot().release(other?.reportId ?? '');
      expect(await slot().claim(later(29 * MINUTE))).toBeUndefined();
      expect(await slot().claim(later(30 * MINUTE))).toBeDefined();
      expect(await slot().claim(later(50 * MINUTE))).toBeUndefined();
      expect(await lost()).toEqual([
        { state: 'waiting', tries: 2, error: 'ads_job_lost', notBefore: later(70 * MINUTE) },
      ]);
    });

    it('[ADS-4] yesterday’s report is queued while the one of the day before still runs', async () => {
      const s = await seller();
      const queue = (day: string, at: Date) =>
        inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, day, at));
      await queue('2026-12-15', later(-2 * DAY));
      for (let i = 0; i < 4; i += 1) await readNext(later(-2 * DAY), () => [], '2026-12-15');
      await queue('2026-12-16', later(-DAY));
      expect(await slot().claim(later(-1))).toBeDefined();
      await queue(TODAY, NOW);
      const daily = (await waiting(s.profile)).filter((r) => r.kind === 'refresh');
      const running = daily.find((r) => r.state === 'running');
      expect(running?.to).toBe('2026-12-15');
      expect(
        daily.filter((r) => r.dataset === running?.dataset).map((r) => [r.state, r.from, r.to]),
      ).toEqual(
        expect.arrayContaining([
          ['running', running?.from, '2026-12-15'],
          ['waiting', running?.from, YESTERDAY],
        ]),
      );
      expect(daily).toHaveLength(5);
    });

    it('[ADS-4][DEL-1] a report that is being stored waits for the admin who leaves its profile out, and then stores nothing', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      const claimed = await slot().claim(NOW);
      const id = claimed?.reportId ?? '';
      const r = await inWs(s.ws, async (c) => {
        await warehouse.asked(c, id, 'R-1', NOW);
        return warehouse.report(c, id);
      });
      if (r === undefined) throw new Error('no report');
      const steps: ((c: TenantContext) => Promise<unknown>)[] = [
        (c: TenantContext) => warehouse.store(c, r, [row(YESTERDAY, 'c1', 500)], TODAY, NOW),
        (c: TenantContext) => warehouse.split(c, r, NOW),
        (c: TenantContext) => warehouse.endHistory(c, r),
      ];
      // As setProfiles does it: the profile first, then its reports.
      const admin = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
      await admin.connect();
      try {
        await admin.query('BEGIN');
        await admin.query(`SET LOCAL lock_timeout = '2s'`);
        await admin.query('SELECT 1 FROM app.ads_profiles WHERE id = $1 FOR UPDATE', [s.profile]);
        const jobs = Promise.all(steps.map((step) => inWs(s.ws, step)));
        jobs.catch(() => undefined);
        await expect
          .poll(
            async () =>
              (
                await root.query(
                  `SELECT 1 FROM pg_stat_activity
                    WHERE usename = 'ob_worker' AND wait_event_type = 'Lock'`,
                )
              ).rowCount,
            { timeout: 10_000 },
          )
          .toBe(steps.length);
        await admin.query('DELETE FROM app.ads_reports WHERE profile_id = $1', [s.profile]);
        await admin.query('UPDATE app.ads_profiles SET picked = false WHERE id = $1', [s.profile]);
        await admin.query('COMMIT');
        expect((await jobs)[0]).toBeUndefined();
      } finally {
        await admin.end();
      }
      for (const name of ['ads_campaign_days', 'ads_coverage', 'ads_reports']) {
        expect(await table(name, s.profile), name).toEqual([]);
      }
    });

    it('[ADS-4][RL-1] Amazon’s "too many" pauses everybody; one seller’s failure waits alone', async () => {
      const [a, b] = [await seller(), await seller()];
      for (const s of [a, b]) {
        await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      }
      const first = await slot().claim(NOW);
      if (first === undefined) throw new Error('nothing to ask for');
      await inWs(first.workspaceId, (c) => warehouse.again(c, first.reportId, 'rate_limited', NOW));
      await slot().release(first.reportId, later(5 * MINUTE));
      expect(await slot().claim(later(4 * MINUTE))).toBeUndefined();
      const then = await slot().claim(later(6 * MINUTE));
      // The first one waits 10 minutes; the others do not wait for it.
      expect(then?.reportId).not.toBe(first.reportId);
    });

    it('[ADS-4] too large: two reports of half the days, one day alone fails, and no day is lost', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      await root.query(`DELETE FROM app.ads_reports WHERE dataset <> 'campaigns'`);
      const days = new Set<string>();
      let failed = 0;
      for (let i = 0; i < 200; i += 1) {
        const at = later(i);
        const claimed = await slot(500).claim(at);
        if (claimed === undefined) break;
        await inWs(s.ws, async (c) => {
          const r = await warehouse.report(c, claimed.reportId);
          if (r === undefined || r.kind === 'history') return;
          const size = (Date.parse(r.to) - Date.parse(r.from)) / DAY + 1;
          if (size > 7) {
            if (!(await warehouse.split(c, r, at))) failed += 1;
            return;
          }
          await warehouse.asked(c, r.id, r.id, at);
          await warehouse.store(c, { ...r, amazonReportId: r.id }, [], TODAY, at);
          for (let d = r.from; d <= r.to; d = addDays(d, 1)) days.add(d);
        });
        await slot().release(claimed.reportId);
        await root.query(`DELETE FROM app.ads_reports WHERE kind = 'history'`);
      }
      expect([days.size, failed]).toEqual([60, 0]);
      expect(await coverage(s.profile)).toEqual([
        { dataset: 'campaigns', from: '2026-10-18', to: YESTERDAY, done: false },
      ]);
      // One day alone cannot be halved.
      const one = await seller();
      await inWs(one.ws, (c) => warehouse.queueRefresh(c, one.profile, TODAY, NOW));
      await root.query('UPDATE app.ads_reports SET from_day = to_day WHERE profile_id = $1', [
        one.profile,
      ]);
      const claimed = await slot().claim(NOW);
      await inWs(one.ws, async (c) => {
        const r = await warehouse.report(c, claimed?.reportId ?? '');
        expect(r && (await warehouse.split(c, r, NOW))).toBe(false);
      });
      expect((await waiting(one.profile)).filter((r) => r.state === 'failed')).toHaveLength(1);
    });
  });

  describe('what is held (ADS-3, ADS-4)', () => {
    it('[ADS-4][AD-5] first 60 days, daily the Provisional ones, on a Sunday 60 again, and after a gap from where it stopped', async () => {
      const s = await seller();
      const ask = (today: string) =>
        inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, today, NOW));
      const spans = async () =>
        (await waiting(s.profile))
          .filter((r) => r.kind === 'refresh' && r.dataset === 'campaigns')
          .map((r) => [r.from, r.to]);
      expect(await ask(TODAY)).toBe(true);
      expect(await spans()).toEqual([['2026-10-18', YESTERDAY]]);
      expect(await ask(TODAY)).toBe(false);
      for (let i = 0; i < 4; i += 1) await readNext(NOW);
      await ask('2026-12-18');
      expect(await spans()).toEqual([['2026-12-04', '2026-12-17']]);
      // Saturday's report was never read: Sunday's covers its days.
      await ask('2026-12-20');
      expect(await spans()).toEqual([['2026-10-21', '2026-12-19']]);
      // Nobody read anything for half a year: every day since is asked for, in parts Amazon takes.
      await ask('2027-06-21');
      expect(await spans()).toEqual([
        ['2026-12-04', '2027-04-02'],
        ['2027-04-03', '2027-06-20'],
      ]);
    });

    it('[ADS-4] history goes back 24 months, newest first, and then stops; Amazon’s own end stops it too', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      const asked: string[] = [];
      for (;;) {
        const r = await readNext(NOW);
        if (r === undefined) break;
        if (r.kind === 'history' && r.dataset === 'campaigns') asked.push(`${r.from} ${r.to}`);
      }
      expect(asked).toEqual([
        '2026-06-20 2026-10-17',
        '2026-02-20 2026-06-19',
        '2025-10-23 2026-02-19',
        '2025-06-25 2025-10-22',
        '2025-02-25 2025-06-24',
        '2024-12-17 2025-02-24',
      ]);
      expect(await coverage(s.profile)).toEqual(
        ['campaigns', 'products', 'search_terms', 'targets'].map((dataset) => ({
          dataset,
          from: '2024-12-17',
          to: YESTERDAY,
          done: true,
        })),
      );
      expect(await waiting(s.profile)).toEqual([]);

      const young = await seller();
      await inWs(young.ws, (c) => warehouse.queueRefresh(c, young.profile, TODAY, NOW));
      for (let i = 0; i < 4; i += 1) await readNext(NOW);
      const claimed = await slot().claim(NOW);
      const ended = await inWs(young.ws, async (c) => {
        const r = await warehouse.report(c, claimed?.reportId ?? '');
        if (r === undefined) throw new Error('no history report');
        await warehouse.endHistory(c, r);
        return r.dataset;
      });
      expect((await coverage(young.profile)).find((x) => x.dataset === ended)?.done).toBe(true);
    });

    it('[ADS-3][ADS-4] reading a day twice changes nothing; a corrected day replaces it; other days stay', async () => {
      const s = await seller();
      const read = async (rows: AdsDayRow[], today: string) => {
        await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, today, NOW));
        await root.query(`DELETE FROM app.ads_reports WHERE kind = 'history'`);
        for (let i = 0; i < 4; i += 1) {
          await readNext(
            NOW,
            (r) => rows.filter((x) => (r.dataset === 'campaigns') === (x.searchTerm === null)),
            today,
          );
          await root.query(`DELETE FROM app.ads_reports WHERE kind = 'history'`);
        }
      };
      const term = (day: string, searchTerm: string, spendPence: number): AdsDayRow => ({
        ...row(day, 'c1', spendPence),
        adGroupId: 'g1',
        targetId: 't1',
        targetText: 'mug',
        matchType: 'broad',
        searchTerm,
        asin: 'B0MOCK0001',
        sellerSku: 'MUG-1',
      });
      const first = [
        row('2026-12-10', 'c1', 700),
        row(YESTERDAY, 'c1', 500),
        row(YESTERDAY, 'c2', 40),
        // One buyer's words twice in a day, in other letters: two lines, none lost.
        term(YESTERDAY, 'blue mug', 300),
        term(YESTERDAY, 'Blue mug', 200),
      ];
      await read(first, TODAY);
      const all = async () =>
        Promise.all(
          ['campaign', 'target', 'term', 'product'].map((k) => table(`ads_${k}_days`, s.profile)),
        );
      const held = await all();
      expect(held.map((rows) => rows.length)).toEqual([3, 1, 2, 1]);
      await root.query('UPDATE app.ads_profiles SET refresh_day = NULL');
      await read(first, TODAY);
      expect(await all()).toEqual(held);

      // Amazon corrected yesterday and took c2's clicks back.
      await read([row('2026-12-10', 'c1', 700), row(YESTERDAY, 'c1', 450)], '2026-12-18');
      const { rows } = await root.query(
        `SELECT d.day::text AS day, c.amazon_campaign_id AS campaign, d.spend_pence::int AS spend
           FROM app.ads_campaign_days d JOIN app.ads_campaigns c ON c.id = d.campaign_id
          WHERE d.profile_id = $1 ORDER BY 1, 2`,
        [s.profile],
      );
      expect(rows).toEqual([
        { day: '2026-12-10', campaign: 'c1', spend: 700 },
        { day: YESTERDAY, campaign: 'c1', spend: 450 },
      ]);
    });

    it('[ADS-3] a report’s unknown campaign keeps its spend, and the next list names it; what Amazon lists no more is archived', async () => {
      const s = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      for (let i = 0; i < 4; i += 1) {
        await readNext(NOW, (r) => (r.dataset === 'campaigns' ? [row(YESTERDAY, '55', 500)] : []));
      }
      const names = async () =>
        (
          await root.query<{ name: string; state: string }>(
            `SELECT name, state FROM app.ads_campaigns WHERE profile_id = $1 ORDER BY name`,
            [s.profile],
          )
        ).rows.map((r) => `${r.name} ${r.state}`);
      expect(await names()).toEqual(['Campaign 55 archived']);
      const campaign = (id: string, name: string) => ({
        id,
        name,
        adProduct: 'sponsored_products' as const,
        targeting: 'manual' as const,
        state: 'enabled' as const,
        budget: { period: 'daily' as const, pence: 1_000 },
        startDate: '2026-11-01',
        endDate: null,
        bidStrategy: 'fixed' as const,
      });
      const store = (campaigns: ReturnType<typeof campaign>[], at: Date) =>
        inWs(s.ws, (c) =>
          warehouse.storeStructure(
            c,
            s.profile,
            {
              campaigns,
              adGroups: [
                { id: 'g1', campaignId: '55', name: 'G', state: 'enabled', defaultBidPence: 40 },
                { id: 'g9', campaignId: '99', name: 'G', state: 'enabled', defaultBidPence: 40 },
              ],
              targets: [
                {
                  id: 't1',
                  campaignId: null,
                  adGroupId: 'g1',
                  negative: false,
                  kind: 'keyword',
                  text: 'mug',
                  matchType: 'exact',
                  state: 'enabled',
                  bidPence: null,
                },
              ],
            },
            at,
          ),
        );
      expect(await store([campaign('55', 'Mugs'), campaign('56', 'Bowls')], NOW)).toEqual({
        leftOut: 1,
      });
      expect(await names()).toEqual(['Bowls enabled', 'Mugs enabled']);
      // The spend is still there, under the same campaign.
      expect(await table('ads_campaign_days', s.profile)).toHaveLength(1);
      await store([campaign('55', 'Mugs')], later(DAY));
      expect(await names()).toEqual(['Bowls archived', 'Mugs enabled']);
    });
  });

  describe('who sees it, and deletion (ADS-3, AD-5)', () => {
    it('[ADS-3][TEN-1] a user without the company, or of another workspace, sees no row of it', async () => {
      const s = await seller();
      const elsewhere = await seller();
      await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      for (let i = 0; i < 4; i += 1) {
        await readNext(NOW, () => [row(YESTERDAY, 'c1', 500)]);
      }
      const other = await company(s.ws);
      const see = async (ctx: TenantContext) => {
        const repo = new AdsAccountRepository(app.db);
        return [await repo.get(ctx, s.account, NOW), (await repo.picked(ctx)).length];
      };
      expect((await see(s.ctx))[1]).toBe(1);
      expect(await see({ workspaceId: s.ws, companyIds: [other] })).toEqual([undefined, 0]);
      expect((await see(elsewhere.ctx))[0]).toBeUndefined();
      // Even plain SQL as the app's role, in the wrong company.
      const client = new pg.Client(cluster.connection('ob_app'));
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.workspace_id', $1, true), set_config('app.company_ids', $2, true)`,
          [s.ws, `{${other}}`],
        );
        for (const name of ['ads_profiles', 'ads_campaigns', 'ads_campaign_days', 'ads_coverage']) {
          const { rows } = await client.query<{ n: string }>(
            `SELECT count(*) AS n FROM app.${name}`,
          );
          expect([name, rows[0]?.n]).toEqual([name, '0']);
        }
        await expect(client.query('SELECT * FROM app.ads_report_slot')).rejects.toThrow(
          'permission denied',
        );
      } finally {
        await client.end();
      }
    });

    it('[AD-5][DEL-1] authorising again stops a lost consent’s clock, never a disconnected or deleted account’s', async () => {
      const s = await seller();
      const again = () =>
        inWs(s.ws, (c) =>
          ads.authorise(c, { channelAccountId: s.account, companyId: s.company }, later(DAY)),
        );
      const clock = async () => (await inWs(s.ws, (c) => ads.get(c, s.account, NOW)))?.deletion;
      await inWs(s.ws, (c) => ads.startDeletion(c, s.account, 'revoked', NOW));
      // A second start never moves day 10.
      await inWs(s.ws, (c) => ads.startDeletion(c, s.account, 'disconnected', later(DAY)));
      expect(await clock()).toEqual({ cause: 'revoked', startedAt: NOW, deletedAt: null });
      expect(await again()).toBe(true);
      expect(await clock()).toBeNull();
      await inWs(s.ws, (c) => ads.startDeletion(c, s.account, 'disconnected', NOW));
      expect(await again()).toBe(false);
      expect((await clock())?.cause).toBe('disconnected');
    });

    /** AD-2: a new campaign that still waits for its write. */
    const makingCampaign = async (s: Seller) => {
      const [id, user] = [randomUUID(), randomUUID()];
      const write = await inWs(s.ws, (c) =>
        new OutboundWriteRepository(db.db).insert(
          c,
          {
            channelAccountId: s.account,
            provider: 'amazon_ads',
            operation: 'amazon_ads.campaign_create',
            urgent: false,
            idempotencyKey: id,
            payload: { draft_id: id, resumed: false },
          },
          NOW,
        ),
      );
      await root.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Ad Editor')`, [
        user,
        `${user}@example.test`,
      ]);
      const own = [s.ws, id, s.company, s.profile];
      await root.query(
        `INSERT INTO app.ads_changes (workspace_id, id, company_id, profile_id, batch_id, position,
           kind, label, user_id, write_id, created_at)
         VALUES ($1, $2, $3, $4, $2, 0, 'campaign_create', 'Mugs', $5, $6, $7)`,
        [...own, user, write.id, NOW],
      );
      await root.query(
        `INSERT INTO app.ads_campaign_drafts (workspace_id, id, company_id, profile_id, name,
           targeting, daily_budget_pence, start_date, bid_strategy, default_bid_pence, switch_on)
         VALUES ($1, $2, $3, $4, 'Mugs', 'auto', 500, '2026-12-25', 'fixed', 40, true)`,
        own,
      );
      await root.query(
        `INSERT INTO app.ads_draft_parts (workspace_id, draft_id, company_id, profile_id, kind,
           position, text) VALUES ($1, $2, $3, $4, 'campaign', 0, 'Mugs')`,
        own,
      );
    };

    /** AD-3: a rule for one campaign that ran and holds its budget. */
    const withRule = async (s: Seller) => {
      const own = [s.ws, randomUUID(), s.company, s.profile];
      const { rows } = await root.query<{ id: string }>(
        'SELECT id FROM app.ads_campaigns WHERE profile_id = $1 ORDER BY id LIMIT 1',
        [s.profile],
      );
      const inCampaign = [...own, rows[0]?.id];
      await root.query(
        `INSERT INTO app.ads_rules (workspace_id, id, company_id, profile_id, name, applies_to,
           all_campaigns, conditions, lookback_days, action, schedule, max_change_bp, min_bid_pence,
           max_bid_pence, position, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Weekend', 'campaigns', false, '[]', 7,
           '{"kind":"set_budget","amountPence":900}', '{"kind":"budget_days","days":[6]}', 1000, 2,
           100, 1, now(), now())`,
        own,
      );
      await root.query(
        `INSERT INTO app.ads_rule_campaigns (workspace_id, rule_id, company_id, profile_id,
           campaign_id) VALUES ($1, $2, $3, $4, $5)`,
        inCampaign,
      );
      await root.query(
        `INSERT INTO app.ads_rule_runs (workspace_id, id, company_id, profile_id, rule_id,
           rule_name, rule_version, dry, state, started_at)
         VALUES ($1, $2, $3, $4, $2, 'Weekend', 1, true, 'running', now())`,
        own,
      );
      await root.query(
        `INSERT INTO app.ads_rule_run_items (workspace_id, run_id, position, company_id, profile_id,
           label, campaign_id, action, capped) VALUES ($1, $2, 0, $3, $4, 'Mugs', $5, 'budget', false)`,
        inCampaign,
      );
      await root.query(
        `INSERT INTO app.ads_rule_budgets (workspace_id, rule_id, company_id, profile_id,
           campaign_id, usual_pence, now_pence, set_pence) VALUES ($1, $2, $3, $4, $5, 500, 900, 900)`,
        inCampaign,
      );
    };

    it('[AD-5][DEL-1][DEL-2] day 10 empties every table that holds a profile’s data, only that account’s, and a restore deletes it again', async () => {
      const [gone, left] = [await seller(), await seller()];
      for (const s of [gone, left]) {
        await inWs(s.ws, (c) => warehouse.queueRefresh(c, s.profile, TODAY, NOW));
      }
      for (let i = 0; i < 8; i += 1) await readNext(NOW, () => [figures]);
      for (const s of [gone, left]) {
        await inWs(s.ws, (c) => warehouse.storeStructure(c, s.profile, structure, NOW));
        await makingCampaign(s);
        await withRule(s);
        await root.query('INSERT INTO app.ads_profile_sellers VALUES ($1, $2, $3, $4)', [
          s.ws,
          s.profile,
          s.account,
          s.company,
        ]);
      }
      // Every table with a profile in it, also one that a later migration adds.
      const { rows: tables } = await root.query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
          WHERE c.relnamespace = 'app'::regnamespace AND c.relkind IN ('r', 'p')
            AND a.attname = 'profile_id' AND NOT a.attisdropped ORDER BY 1`,
      );
      const held = async (s: Seller) => {
        const out: Record<string, number> = {};
        for (const { name } of tables) out[name] = (await table(name, s.profile)).length;
        for (const name of ['ads_profiles', 'credentials', 'notifications']) {
          const { rows } = await root.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM app.${name} WHERE channel_account_id = $1`,
            [s.account],
          );
          out[name] = rows[0]?.n ?? 0;
        }
        return out;
      };
      const before = await held(left);
      // Nothing passes by being empty.
      expect(tables.filter((t) => before[t.name] === 0)).toEqual([]);
      const started = later(-10 * DAY);
      // The purge refuses an account whose day 10 has not come.
      await expect(inWs(gone.ws, (c) => ads.purge(c, gone.account, NOW))).rejects.toThrow(
        'marked deleted',
      );
      await inWs(gone.ws, async (c) => {
        await ads.startDeletion(c, gone.account, 'revoked', started);
        await ads.markDeleted(c, gone.account, started, NOW);
        await ads.purge(c, gone.account, NOW);
      });
      expect(Object.values(await held(gone)).every((n) => n === 0)).toBe(true);
      expect(await held(left)).toEqual(before);
      // Nobody can give this account its consent back.
      expect(
        await inWs(gone.ws, (c) =>
          ads.authorise(c, { channelAccountId: gone.account, companyId: gone.company }, NOW),
        ),
      ).toBe(false);

      // A copy from before: `left` was deleted since, and the journal says so.
      const c = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
      await c.connect();
      try {
        await c.query('CREATE TEMP TABLE replay_journal (line text)');
        for (const s of [gone, left]) {
          await c.query('INSERT INTO replay_journal VALUES ($1)', [
            JSON.stringify({
              type: 'account_deleted',
              workspace_id: s.ws,
              channel_account_id: s.account,
              at: NOW.toISOString(),
            }),
          ]);
        }
        await c.query(REPLAY);
      } finally {
        await c.end();
      }
      expect(Object.values(await held(left)).every((n) => n === 0)).toBe(true);
      expect((await inWs(left.ws, (c2) => ads.get(c2, left.account, NOW)))?.deletion).toEqual({
        cause: 'disconnected',
        startedAt: started,
        deletedAt: NOW,
      });
    });

    it('[AD-5][ADS-2] one command ends every Ads account of the platform: nothing is read any more, and all are at day 10', async () => {
      const [a, b] = [await seller(), await seller()];
      await inWs(a.ws, (c) => ads.startDeletion(c, a.account, 'revoked', later(-20 * DAY)));
      await inWs(b.ws, (c) => warehouse.queueRefresh(c, b.profile, TODAY, NOW));
      expect(await endAllAds(owner.db, NOW)).toBeGreaterThanOrEqual(2);
      const started = async (s: Seller) =>
        (await inWs(s.ws, (c) => ads.get(c, s.account, NOW)))?.deletion;
      expect(await started(a)).toEqual({
        cause: 'disconnected',
        startedAt: later(-20 * DAY),
        deletedAt: null,
      });
      expect((await started(b))?.startedAt).toEqual(later(-10 * DAY));
      expect(await slot().claim(NOW)).toBeUndefined();
      expect(await inWs(b.ws, (c) => ads.picked(c))).toEqual([]);
    });
  });
});
