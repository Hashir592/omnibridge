import { randomUUID } from 'node:crypto';
import { addDays, londonDate, Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AdsAccountRepository,
  AdsReportSlot,
  AdsWarehouse,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  migrateMain,
  NotificationRepository,
  Tenancy,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createAdsAdapter } from '@omnibridge/provider-ads';
import { AccessTokenCache, ProviderHttp, type SyncPorts } from '@omnibridge/provider-kit';
import {
  ADS_CAMPAIGNS,
  ADS_UK_PROFILE,
  adsReportTotals,
  buildMockServer,
  ScenarioStore,
  type AdsReportDataset,
} from '@omnibridge/provider-mocks';
import {
  GovernorWait,
  type AdsReportPayload,
  type JobDefinition,
  type SendInput,
} from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  adsProfilesHandler,
  adsReportHandler,
  adsReportsPerDay,
  adsStructureHandler,
  sendNextAdsReport,
} from './ads.ts';
import { adsWatchHandler } from './ads-watch.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
/** The mock dates its reports from today; 11:00 UTC is after 04:00 in London, all year. */
const TODAY = londonDate(new Date());
const NOW = new Date(`${TODAY}T11:00:00.000Z`);
const MINUTE = 60_000;
const DAY = 86_400_000;

interface Sent {
  type: string;
  key: string;
  account: string | undefined;
  payload: unknown;
}

/** T-1901 in the worker, against the Ads mock: what is read, how often it asks, and the watch. */
describe('Amazon Ads in the worker (ADS-2 to ADS-4, ADS-6, AD-5)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let mockUrl = '';
  let ports: Omit<SyncPorts, 'cursors'>;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let ads: AdsAccountRepository;
  let warehouse: AdsWarehouse;
  let company = '';
  let clock = NOW;
  let perDay = 90;
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const A = randomUUID();
  const sent: Sent[] = [];
  const raised: [string, Record<string, unknown>, string][] = [];
  const platform: string[] = [];
  const queue = {
    send: <P>(def: JobDefinition, input: SendInput<P>) => {
      sent.push({
        type: def.type,
        key: input.idempotencyKey,
        account: input.channelAccountId,
        payload: input.payload,
      });
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);
  const slot = () => new AdsReportSlot(db.db, { perDay });
  const adapter = () =>
    Promise.resolve(
      createAdsAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
        now: () => clock,
      }),
    );
  const job = <P extends object>(type: string, id: string, payload: P) => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: A,
      channel_account_id: id,
      idempotency_key: randomUUID(),
      attempt: 1,
      type,
      payload,
    },
    payload,
    attempt: 1,
    progress: () => Promise.resolve(),
  });

  /** An Ads account with its token; the mock knows it by that token. */
  const connect = async (at = clock) => {
    const refresh = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    const id = await inA(async (c) => {
      const account = await new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'amazon_ads',
        displayName: 'Amazon Ads',
      });
      await credentials.replace(c, account, 'amazon_ads', refresh);
      await ads.authorise(c, { channelAccountId: account, companyId: company }, at);
      return account;
    });
    return { id, key: refresh.reveal() };
  };
  const readProfiles = (id: string) =>
    adsProfilesHandler({ ports, adapter, logger, ads }).prepare(job('ads.profiles', id, {}));
  const pick = async (id: string) =>
    inA(
      async (c) =>
        (
          await ads.setProfiles(
            c,
            { actor: { kind: 'system' } },
            {
              channelAccountId: id,
              profiles: [{ amazonProfileId: ADS_UK_PROFILE, amazonAccountId: null }],
              deleteRemoved: false,
            },
            clock,
          )
        ).added[0] ?? '',
    );
  const readStructure = (id: string, profile: string) =>
    adsStructureHandler({ ports, adapter, logger, ads, warehouse }).prepare(
      job('ads.structure', id, { profile_id: profile }),
    );
  /** Connected, listed and picked, with its lists read and its daily reports waiting. */
  const ready = async () => {
    const { id, key } = await connect();
    await readProfiles(id);
    const profile = await pick(id);
    await readStructure(id, profile);
    return { id, key, profile };
  };
  /** One minute of the platform: the place goes to the next report, if it is free. */
  const minute = async () => {
    sent.length = 0;
    await sendNextAdsReport({ slot: slot(), queue, now: clock });
    return sent.find((s) => s.type === 'ads.report');
  };
  const runReport = (s: Pick<Sent, 'account' | 'payload'>) =>
    adsReportHandler({
      ports,
      adapter,
      logger,
      slot: slot(),
      warehouse,
      notifier: {
        raisePlatform: (_ctx, notice) => {
          platform.push(notice.type);
          return Promise.resolve({
            id: notice.record.id,
            version: 1,
            created: true,
            escalated: false,
            reopened: false,
          });
        },
      },
    })
      .prepare(job('ads.report', s.account ?? '', s.payload as AdsReportPayload))
      .catch((err: unknown) => {
        if (err instanceof GovernorWait) return 'waits' as const;
        throw err;
      });
  /** The next report until it is done; undefined when none may be asked for now. */
  const nextReport = async () => {
    const s = await minute();
    if (s === undefined) return undefined;
    for (let i = 0; i < 20; i += 1) {
      const result = await runReport(s);
      if (result !== 'waits') return result;
      clock = new Date(clock.getTime() + MINUTE);
    }
    throw new Error('the report never came');
  };
  const mockCounts = async () =>
    (await (await fetch(`${mockUrl}/_mock/ads/reports`)).json()) as {
      created: number;
      maxRunning: number;
      refusedBusy: number;
    };
  const reports = async (profile: string) =>
    (
      await root.query<{ kind: string; dataset: string; state: string; error: string | null }>(
        `SELECT kind, dataset, state, error FROM app.ads_reports WHERE profile_id = $1
          ORDER BY kind DESC, dataset`,
        [profile],
      )
    ).rows;
  const slotRow = async () =>
    (
      await root.query<{ sent: number; holder: string | null; paused: Date | null }>(
        'SELECT sent::integer AS sent, holder, paused_until AS paused FROM app.ads_report_slot',
      )
    ).rows[0];
  const watch = () =>
    inA((ctx) =>
      adsWatchHandler({
        ads,
        accounts: new ChannelAccountRepository(db.db),
        audit: new AuditLog(db.db),
        notifier: ports.notifier,
        queue,
        logger,
        now: () => clock,
      })({ ...job('ads.watch', '', {}), ctx }),
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    ads = new AdsAccountRepository(db.db);
    warehouse = new AdsWarehouse(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: mockUrl });
    connections = new ConnectionRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({
        keyring: parseKeyring('secrets', generateKekLine(1)),
        logger,
        environment: 'mock',
      }),
    );
    ports = {
      tenancy,
      accounts: connections,
      credentials,
      health: connections,
      notifier: new Notifier({
        store: new NotificationRepository(db.db),
        now: () => clock,
        onRaised: (_ctx, raise) => {
          raised.push([raise.type.code, raise.params, raise.record.id]);
          return Promise.resolve();
        },
      }),
      tokens: new AccessTokenCache(),
      governor: {
        admit: () => Promise.resolve({ ok: true, usageRecorded: false }),
        run: (_input, fn) => fn(),
      },
      now: () => clock,
    };
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Ads worker test' }),
    );
  }, 300_000);

  beforeEach(async () => {
    clock = NOW;
    perDay = 90;
    sent.length = 0;
    raised.length = 0;
    platform.length = 0;
    scenarios.clear();
    await fetch(`${mockUrl}/_mock/ads/reports`, { method: 'DELETE' });
    await root.query('DELETE FROM app.ads_reports');
    await root.query(
      `UPDATE app.ads_report_slot SET day = '2000-01-01', sent = 0, refreshes = 0, holder = NULL,
              held_until = NULL, paused_until = NULL`,
    );
    // The mock's profile is one company's at a time (ADS-2): the last test's is gone.
    await root.query(`UPDATE app.ads_profiles SET picked = false, amazon_account_id = NULL`);
    company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: `Ads ${randomUUID().slice(0, 6)} Ltd`,
        tradingName: `Ads ${randomUUID().slice(0, 6)}`,
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[ADS-2][ADS-3][ADS-4][ADS-6] from the consent to the figures: the profiles, the campaigns, then the four daily reports to the penny', async () => {
    const { id } = await connect();
    expect(await readProfiles(id)).toEqual({ read: 1 });
    const listed = await inA((c) => ads.get(c, id, clock));
    expect(listed?.profilesState).toBe('ready');
    expect(listed?.profiles).toMatchObject([
      { amazonProfileId: ADS_UK_PROFILE, name: 'Mock Shop One', canEdit: true, picked: false },
    ]);
    const profile = await pick(id);
    const lists = await readStructure(id, profile);
    expect(lists).toMatchObject({ leftOut: 0 });
    const { rows: campaigns } = await root.query<{ id: string }>(
      'SELECT amazon_campaign_id AS id FROM app.ads_campaigns WHERE profile_id = $1',
      [profile],
    );
    // The one in euros is in no UK list.
    const { foreign, ...british } = ADS_CAMPAIGNS;
    expect(campaigns.map((c) => c.id).sort()).toEqual(Object.values(british).sort());
    expect(campaigns.map((c) => c.id)).not.toContain(foreign);

    const [from, to] = [addDays(TODAY, -60), addDays(TODAY, -1)];
    for (let i = 0; i < 4; i += 1) expect(await nextReport()).toMatchObject({ report: 'stored' });
    const tables: Record<AdsReportDataset, string> = {
      campaigns: 'ads_campaign_days',
      targets: 'ads_target_days',
      search_terms: 'ads_term_days',
      products: 'ads_product_days',
    };
    for (const [dataset, table] of Object.entries(tables) as [AdsReportDataset, string][]) {
      const { rows } = await root.query(
        `SELECT sum(impressions)::int AS impressions, sum(clicks)::int AS clicks,
                sum(spend_pence)::int AS "spendPence", sum(orders)::int AS orders,
                sum(units)::int AS units, sum(sales_pence)::int AS "salesPence"
           FROM app.${table} WHERE profile_id = $1`,
        [profile],
      );
      expect([dataset, rows[0]]).toEqual([dataset, adsReportTotals(dataset, from, to)]);
    }
    // One at a time, each counted once; next is the time before these 60 days.
    expect(await mockCounts()).toMatchObject({ created: 4, maxRunning: 1, refusedBusy: 0 });
    expect((await slotRow())?.sent).toBe(4);
    expect((await reports(profile)).map((r) => r.kind)).toEqual(Array(4).fill('history'));
  });

  it('[ADS-4] a send whose answer never came is counted, and at the cap nothing is sent', async () => {
    const { key, profile } = await ready();
    perDay = 2;
    // A refusal is an answer: it was sent, so it counts.
    scenarios.set('amazon_ads', key, 'ads_no_reports');
    expect(await nextReport()).toMatchObject({ report: 'again' });
    expect((await slotRow())?.sent).toBe(1);
    scenarios.clear();
    expect(await nextReport()).toMatchObject({ report: 'stored' });
    expect((await slotRow())?.sent).toBe(2);
    const before = await mockCounts();
    expect(await nextReport()).toBeUndefined();
    // Even a job that has the place does not send when the day filled up meanwhile.
    perDay = 3;
    const s = await minute();
    perDay = 2;
    expect(s && (await runReport(s))).toEqual({ report: 'again', code: 'ads_day_full' });
    expect(await mockCounts()).toEqual(before);
    expect(await reports(profile)).toHaveLength(4);
  });

  it('[ADS-4][RL-1] a 429 pauses the reports of every seller, and the refused one is asked for again', async () => {
    const { key } = await ready();
    const s = await minute();
    scenarios.set('amazon_ads', key, 'rate_limit_storm');
    expect(s && (await runReport(s))).toMatchObject({ report: 'again' });
    scenarios.clear();
    expect((await slotRow())?.holder).toBeNull();
    expect(await minute()).toBeUndefined();
    clock = new Date(clock.getTime() + 2 * MINUTE);
    expect(await minute()).toBeDefined();
  });

  it('[ADS-4] Amazon’s own failure is asked for again, a report too large is halved, and one that never comes is given up', async () => {
    const { key, profile } = await ready();
    scenarios.set('amazon_ads', key, 'ads_report_failed');
    expect(await nextReport()).toEqual({ report: 'again', code: 'ads_report_failed' });
    scenarios.clear();
    scenarios.set('amazon_ads', key, 'ads_report_too_large');
    expect(await nextReport()).toEqual({ report: 'split' });
    // The other reports of 60 days are halved too, then half of one comes in.
    const next: unknown[] = [];
    while (next.length < 9 && !JSON.stringify(next).includes('stored')) {
      next.push(await nextReport());
    }
    expect(next.slice(0, -1)).toEqual(next.slice(1).map(() => ({ report: 'split' })));
    expect(next.at(-1)).toMatchObject({ report: 'stored' });
    scenarios.clear();
    expect(platform).toEqual([]);

    await fetch(`${mockUrl}/_mock/ads/reports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ polls: 10_000 }),
    });
    const s = await minute();
    if (s === undefined) throw new Error('nothing to ask for');
    const started = clock.getTime();
    let result: unknown;
    do {
      result = await runReport(s);
      clock = new Date(clock.getTime() + 10 * MINUTE);
    } while (result === 'waits');
    expect(result).toEqual({ report: 'again', code: 'ads_stale' });
    expect(clock.getTime() - started).toBeLessThan(4 * 60 * MINUTE);
    expect((await reports(profile)).some((r) => r.error === 'ads_stale')).toBe(true);
  });

  it('[ADS-4] a report in a format we do not know stores nothing and tells the platform', async () => {
    const { key, profile } = await ready();
    scenarios.set('amazon_ads', key, 'ads_report_changed_format');
    expect(await nextReport()).toMatchObject({ report: 'again' });
    const { rows } = await root.query('SELECT 1 FROM app.ads_coverage WHERE profile_id = $1', [
      profile,
    ]);
    expect(rows).toEqual([]);
    expect(await reports(profile)).toHaveLength(4);
  });

  it('[ADS-2][INT-3] a consent taken back at Amazon marks the account, and the watch starts its clock', async () => {
    const { id, key } = await ready();
    scenarios.set('amazon_ads', key, 'revoked');
    clock = new Date(clock.getTime() + 2 * 60 * MINUTE);
    const s = await minute();
    expect(s && (await runReport(s))).toMatchObject({ report: 'again' });
    await watch();
    expect((await inA((c) => ads.get(c, id, clock)))?.deletion?.cause).toBe('revoked');
    expect(await minute()).toBeUndefined();
  });

  it('[AD-5][DEL-1][DEL-3] the clock warns on days 1, 5 and 9; on day 10 nothing of the account is left and the deletion is journalled', async () => {
    const { id, profile } = await ready();
    for (let i = 0; i < 4; i += 1) await nextReport();
    const started = clock;
    await inA((c) => ads.startDeletion(c, id, 'disconnected', started));
    const of = () => raised.filter(([, , record]) => record === id).map(([t, p]) => [t, p]);
    for (const day of [1, 5, 9]) {
      clock = new Date(started.getTime() + day * DAY + MINUTE);
      raised.length = 0;
      await watch();
      await watch();
      expect(of()).toEqual([['channel.deletion_scheduled', { day, days_left: 10 - day }]]);
    }
    sent.length = 0;
    clock = new Date(started.getTime() + 10 * DAY);
    await watch();
    await watch();
    expect(sent.filter((s) => s.account === id || s.type === 'pii.delete')).toMatchObject([
      {
        type: 'pii.delete',
        key: `amazon_revocation:${id}:${String(started.getTime())}`,
        payload: {
          trigger: 'amazon_revocation',
          scope: { type: 'channel_account', channel_account_id: id },
        },
      },
    ]);
    for (const table of [
      'ads_campaigns',
      'ads_ad_groups',
      'ads_targets',
      'ads_campaign_days',
      'ads_target_days',
      'ads_term_days',
      'ads_product_days',
      'ads_coverage',
      'ads_reports',
    ]) {
      const { rows } = await root.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.${table} WHERE profile_id = $1`,
        [profile],
      );
      expect([table, rows[0]?.n]).toEqual([table, '0']);
    }
    for (const table of ['ads_profiles', 'credentials', 'notifications']) {
      const { rows } = await root.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.${table} WHERE channel_account_id = $1`,
        [id],
      );
      expect([table, rows[0]?.n]).toEqual([table, '0']);
    }
    const { rows } = await root.query<{ deleted: Record<string, number>; archived: boolean }>(
      `SELECT d.deleted, c.archived_at IS NOT NULL AS archived FROM app.account_deletions d
         JOIN app.channel_accounts c ON c.id = d.channel_account_id
        WHERE d.channel_account_id = $1`,
      [id],
    );
    expect(rows).toMatchObject([{ archived: true, deleted: { ads_profiles: 1, credentials: 1 } }]);
    expect(rows[0]?.deleted.ads_campaign_days).toBeGreaterThan(0);
  });

  it('[AD-5][NTF-1] the consent is asked for again 30 days before its year ends; at the end the clock starts by itself', async () => {
    const { id } = await connect();
    const day = (n: number) => new Date(NOW.getTime() + n * DAY);
    const told = () => raised.filter(([, , r]) => r === id).map(([t]) => t);
    clock = day(334);
    await watch();
    expect(told()).toEqual([]);
    clock = day(335);
    await watch();
    expect(told()).toEqual(['channel.auth_expiring']);
    clock = day(366);
    await watch();
    expect((await inA((c) => ads.get(c, id, clock)))?.deletion).toMatchObject({
      cause: 'revoked',
      startedAt: day(365),
    });
  });

  it('[ADS-3][ADS-4] the daily read starts once a day from 04:00 London, and again an hour later only while a list is missing', async () => {
    const { id } = await connect();
    await readProfiles(id);
    const profile = await pick(id);
    const asked = async (at: Date) => {
      clock = at;
      sent.length = 0;
      await watch();
      return sent.filter((s) => s.account === id).map((s) => [s.type, s.payload]);
    };
    const wanted = [['ads.structure', { profile_id: profile }]];
    const midnight = new Date(`${addDays(TODAY, 1)}T00:00:00.000Z`).getTime();
    expect(await asked(new Date(midnight + 90 * MINUTE))).toEqual([]);
    expect(await asked(new Date(midnight + 5 * 60 * MINUTE))).toEqual(wanted);
    await readStructure(id, profile);
    expect(await asked(new Date(midnight + 6 * 60 * MINUTE))).toEqual([]);
  });

  it('[ADS-4] the day’s cap is a setting, and a wrong one stops the worker', () => {
    expect([adsReportsPerDay(undefined), adsReportsPerDay('40')]).toEqual([90, 40]);
    for (const bad of ['0', '-1', 'many', '1.5', '']) {
      expect(() => adsReportsPerDay(bad)).toThrow('ADS_REPORTS_PER_DAY');
    }
  });
});
