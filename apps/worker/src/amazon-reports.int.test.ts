import { randomUUID } from 'node:crypto';
import { AMAZON_HEALTH_DEFAULTS, Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AmazonHealthRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  DeletionLog,
  migrateMain,
  NotificationRepository,
  Tenancy,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import { AccessTokenCache, ProviderHttp, type SyncPorts } from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import { GovernorWait, type AmazonReportPayload, type PreparingJob } from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { amazonReportHandler } from './amazon-reports.ts';
import { gateAmazonAccounts } from './amazon.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
/** The mock dates its reports from today. */
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);

/** T-1802 in the worker, against the Amazon mock: the daily reports, what they store and alert. */
describe('Amazon daily reports (HLT-1, HLT-4 to HLT-6, CS-4)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let amazon: AmazonAccountRepository;
  let health: AmazonHealthRepository;
  let company = '';
  let clock = NOW;
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const A = randomUUID();
  const calls: string[] = [];
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);

  const run = async (id: string, report: AmazonReportPayload['report']) => {
    const job: PreparingJob<AmazonReportPayload> = {
      jobId: randomUUID(),
      envelope: {
        workspace_id: A,
        channel_account_id: id,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'amazon.report',
        payload: { report },
      },
      payload: { report },
      attempt: 1,
      progress: () => Promise.resolve(),
    };
    return amazonReportHandler({
      ports,
      adapter: () =>
        Promise.resolve(
          createAmazonAdapter({
            http,
            clientId: new Secret('synthetic-client-id'),
            clientSecret: new Secret('synthetic-client-secret'),
          }),
        ),
      health,
      notifier: ports.notifier,
      logger,
    })
      .prepare(job)
      .catch((err: unknown) => err);
  };
  /** Asked for, still being built, then read: what the third run answers. */
  const readReport = async (id: string, report: AmazonReportPayload['report']) => {
    expect(await run(id, report)).toBeInstanceOf(GovernorWait);
    expect(await run(id, report)).toBeInstanceOf(GovernorWait);
    return run(id, report);
  };
  const connect = async () => {
    const id = await inA((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'amazon',
        displayName: 'Amazon UK',
      }),
    );
    const refresh = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    await inA((c) => credentials.replace(c, id, 'amazon', refresh));
    const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
    await inA((c) =>
      amazon.authorise(c, { channelAccountId: id, companyId: company, sellingPartnerId }, NOW),
    );
    await inA((c) => amazon.confirm(c, id, NOW, NOW));
    return { id, seller: refresh.reveal() };
  };
  const card = async (id: string) =>
    (await inA((c) => health.cards(c, {}, TODAY))).find((c) => c.channelAccountId === id);
  /** The account's notices: type, record kind, params, and whether each is still open. */
  const notices = async (id: string) =>
    (
      await root.query<{ type: string; kind: string; open: boolean; version: string }>(
        `SELECT type, record_kind AS kind, resolved_at IS NULL AS open, version
           FROM app.notifications WHERE channel_account_id = $1 ORDER BY type, record_kind`,
        [id],
      )
    ).rows.map((n) => [n.type, n.kind, n.open, Number(n.version)]);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    health = new AmazonHealthRepository(db.db);
    http = new ProviderHttp({
      mode: 'mock',
      mocksUrl: await mock.listen({ host: '127.0.0.1', port: 0 }),
    });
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
      accounts: gateAmazonAccounts(connections, amazon),
      credentials,
      health: connections,
      notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      tokens: new AccessTokenCache(),
      governor: {
        admit: ({ api }) => {
          calls.push(api);
          return Promise.resolve({ ok: true, usageRecorded: false });
        },
        run: (_input, fn) => fn(),
      },
      now: () => clock,
    };
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Amazon reports test' }),
    );
    company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Rep Ltd',
        tradingName: 'Rep',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  });

  beforeEach(() => {
    clock = NOW;
    calls.length = 0;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[HLT-1] the health report is asked for once, waited for through the queue, then on the card', async () => {
    const { id } = await connect();
    expect(await readReport(id, 'health')).toEqual({ report: 'read', stored: 1 });
    expect(calls.filter((c) => c.startsWith('reports.'))).toEqual([
      'reports.createReport',
      'reports.getReport',
      'reports.getReport',
      'reports.getReportDocument',
    ]);
    const c = await card(id);
    expect(c?.health).toMatchObject({ status: 'normal', rating: 'good' });
    expect(c?.health?.metrics.late_shipment_rate.value).toBe(1.2);
    expect(c?.failedAt).toBeNull();
    // Every metric is good: nothing to tell anyone.
    expect(await notices(id)).toEqual([]);
  });

  it('[HLT-4] a band and the account status that change alert once, clear when good again, and alert anew', async () => {
    const { id, seller } = await connect();
    scenarios.set('amazon', seller, 'health_at_risk');
    await readReport(id, 'health');
    const bad = (open: boolean, version: number) => [
      ['health.band_changed', 'amazon_late_shipment_rate', open, version],
      ['health.status_changed', 'channel_account', open, version],
    ];
    expect(await notices(id)).toEqual(bad(true, 1));
    // The next day it is the same: no new notice.
    await readReport(id, 'health');
    expect(await notices(id)).toEqual(bad(true, 1));
    scenarios.clear();
    await readReport(id, 'health');
    expect(await notices(id)).toEqual(bad(false, 1));
    scenarios.set('amazon', seller, 'health_at_risk');
    await readReport(id, 'health');
    expect(await notices(id)).toEqual(bad(true, 2));
  });

  it('[HLT-4] a metric that is good again clears its notice, also when changed thresholds made it so', async () => {
    const { id, seller } = await connect();
    scenarios.set('amazon', seller, 'health_at_risk');
    await readReport(id, 'health');
    await inA((c) =>
      health.putThresholds(
        c,
        { ...AMAZON_HEALTH_DEFAULTS, late_shipment_rate: { at_risk: 10, critical: 20 } },
        NOW,
      ),
    );
    await readReport(id, 'health');
    await inA((c) => health.putThresholds(c, AMAZON_HEALTH_DEFAULTS, NOW));
    expect(await notices(id)).toEqual([
      ['health.band_changed', 'amazon_late_shipment_rate', false, 1],
      ['health.status_changed', 'channel_account', true, 1],
    ]);
  });

  it('[CS-4][HLT-6] feedback is stored without the rater’s email; only recent 3 stars or fewer alert, once', async () => {
    const { id } = await connect();
    expect(await readReport(id, 'feedback')).toEqual({ report: 'read', stored: 3 });
    const feedback = (await card(id))?.feedback;
    expect(feedback?.recent.map((f) => [f.stars, f.comment])).toEqual([
      [3, 'Arrived a day late'],
      [1, 'Wrong colour, write to [removed]'],
      [2, null],
    ]);
    // The older two are history from before the account was connected.
    expect(await notices(id)).toEqual([['cs.negative_feedback', 'amazon_feedback', true, 1]]);
    await readReport(id, 'feedback');
    expect(await notices(id)).toEqual([['cs.negative_feedback', 'amazon_feedback', true, 1]]);
    const { rows } = await root.query<{ found: string }>(
      `SELECT count(*) AS found FROM app.amazon_feedback f WHERE f::text LIKE '%PIIMARK%'`,
    );
    expect(rows).toEqual([{ found: '0' }]);
  });

  /** An order of the account with a buyer record, as the order polls store it. */
  const orderOf = async (account: string, ref: string) => {
    const piiRef = randomUUID();
    await root.query(
      `INSERT INTO app.orders
         (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
          pii_ref, pii_subject, status, raw_status, placed_at, source_updated_at, tax_point_date,
          goods_pence, gross_pence, stock_moves, created_at, updated_at)
       VALUES ($1, $2::uuid, $3, 'amazon', 'amazon', $4, $5, $6, $2::uuid::text, 'dispatched', 'x', $7, $7,
               '2026-11-20', 100, 100, false, $7, $7)`,
      [A, randomUUID(), company, account, ref, piiRef, NOW],
    );
    return piiRef;
  };
  /** The db-main half of a deletion run that removed these buyer records. */
  const deleted = (trigger: string, account: string, piiRefs: string[]) =>
    inA((c) =>
      new DeletionLog(db.db).record(
        c,
        {
          id: randomUUID(),
          trigger,
          scopeType: 'refs',
          scope: { type: 'refs' },
          channelAccountId: null,
          startedAt: NOW,
          finishedAt: NOW,
        },
        piiRefs.map((piiRef) => ({ piiRef, channelAccountId: account })),
      ),
    );
  const feedbackOf = async (account: string) =>
    (
      await root.query<{
        ref: string;
        stars: string;
        day: string;
        comment: string | null;
        removed: boolean;
      }>(
        `SELECT order_ref AS ref, stars, left_on::text AS day, comment,
                text_removed_at IS NOT NULL AS removed
           FROM app.amazon_feedback WHERE channel_account_id = $1 ORDER BY order_ref`,
        [account],
      )
    ).rows;
  /** The same feedback, but the words on one order removed. */
  const oneCleared = (rows: Awaited<ReturnType<typeof feedbackOf>>, ref: string) =>
    rows.map((r) => (r.ref === ref ? { ...r, comment: null, removed: true } : r));

  it('[HLT-6][DEL-4] an erasure request clears the comment on that order for good; the stars, the date and every other feedback stay', async () => {
    const { id } = await connect();
    const { id: other } = await connect();
    await readReport(id, 'feedback');
    await readReport(other, 'feedback');
    const [before, theirs] = [await feedbackOf(id), await feedbackOf(other)];
    const mine = before.find((r) => r.comment !== null)?.ref ?? '';
    const pii = await orderOf(id, mine);
    // The same order ID on another account is another order.
    await orderOf(other, mine);
    await deleted('erasure', id, [pii]);
    expect(await feedbackOf(id)).toEqual(oneCleared(before, mine));
    // Amazon's next report still has the words.
    await readReport(id, 'feedback');
    expect(await feedbackOf(id)).toEqual(oneCleared(before, mine));
    expect(await feedbackOf(other)).toEqual(theirs);
  });

  it('[HLT-6][DEL-4] feedback that first comes after the erasure comes without its comment', async () => {
    const { id: first } = await connect();
    await readReport(first, 'feedback');
    const all = await feedbackOf(first);
    const ref = all.find((r) => r.comment !== null)?.ref ?? '';
    const { id } = await connect();
    await deleted('erasure', id, [await orderOf(id, ref)]);
    await readReport(id, 'feedback');
    expect(await feedbackOf(id)).toEqual(oneCleared(all, ref));
  });

  it('[HLT-6][DEL-4] an expired buyer record clears no comment, and a rating without words is not marked', async () => {
    const { id } = await connect();
    await readReport(id, 'feedback');
    const before = await feedbackOf(id);
    const [worded, silent] = [
      before.find((r) => r.comment !== null)?.ref ?? '',
      before.find((r) => r.comment === null)?.ref ?? '',
    ];
    await deleted('expiry', id, [await orderOf(id, worded)]);
    await deleted('erasure', id, [await orderOf(id, silent)]);
    await readReport(id, 'feedback');
    expect(await feedbackOf(id)).toEqual(before);
    expect(before.filter((r) => r.removed)).toEqual([]);
  });

  it('[ORD-7] returns: a new A-to-z claim alerts once and clears when it goes; an old one on the first report does not', async () => {
    const { id, seller } = await connect();
    const seenOn = async () =>
      (
        await root.query<{ day: string | null }>(
          `SELECT claim_seen_on::text AS day FROM app.amazon_returns
            WHERE channel_account_id = $1 ORDER BY order_ref`,
          [id],
        )
      ).rows.map((r) => r.day);
    expect(await readReport(id, 'returns')).toEqual({ report: 'read', stored: 2 });
    expect(await notices(id)).toEqual([]);
    scenarios.set('amazon', seller, 'atoz_claim');
    await readReport(id, 'returns');
    const claim = (open: boolean) => [['orders.atoz_return', 'amazon_return', open, 1]];
    expect(await notices(id)).toEqual(claim(true));
    expect(await seenOn()).toEqual([TODAY, null]);
    // The next day: the same claim keeps its first day and is no news.
    clock = new Date(NOW.getTime() + 86_400_000);
    await readReport(id, 'returns');
    expect(await seenOn()).toEqual([TODAY, null]);
    expect(await notices(id)).toEqual(claim(true));
    scenarios.clear();
    await readReport(id, 'returns');
    expect(await seenOn()).toEqual([null, null]);
    expect(await notices(id)).toEqual(claim(false));
    const { rows } = await root.query<{ found: string }>(
      `SELECT count(*) AS found FROM app.amazon_returns r WHERE r::text LIKE '%PIIMARK%'`,
    );
    expect(rows).toEqual([{ found: '0' }]);
  });

  it('[ORD-7] after reports with no returns at all, the first claim is new: it has its day', async () => {
    const { id, seller } = await connect();
    scenarios.set('amazon', seller, 'report_cancelled');
    await run(id, 'returns');
    expect(await run(id, 'returns')).toEqual({ report: 'none' });
    scenarios.set('amazon', seller, 'atoz_claim');
    await readReport(id, 'returns');
    const { rows } = await root.query<{ day: string }>(
      `SELECT claim_seen_on::text AS day FROM app.amazon_returns
        WHERE channel_account_id = $1 AND a_to_z`,
      [id],
    );
    expect(rows).toEqual([{ day: TODAY }]);
  });

  it('[ORD-7] a claim already on the first report alerts when recent, with no day it was first seen', async () => {
    const { id, seller } = await connect();
    scenarios.set('amazon', seller, 'atoz_claim');
    await readReport(id, 'returns');
    expect(await notices(id)).toEqual([['orders.atoz_return', 'amazon_return', true, 1]]);
    const { rows } = await root.query<{ n: string }>(
      `SELECT count(*) AS n FROM app.amazon_returns
        WHERE channel_account_id = $1 AND claim_seen_on IS NOT NULL`,
      [id],
    );
    expect(rows).toEqual([{ n: '0' }]);
    // A month-old one is history.
    clock = new Date(NOW.getTime() + 30 * 86_400_000);
    const late = await connect();
    scenarios.set('amazon', late.seller, 'atoz_claim');
    await readReport(late.id, 'returns');
    expect(await notices(late.id)).toEqual([]);
  });

  it('[HLT-4] a report in a format we do not know keeps the older figures, says so, and tells the platform', async () => {
    const { id, seller } = await connect();
    await readReport(id, 'health');
    scenarios.set('amazon', seller, 'report_changed_format');
    for (const report of ['health', 'feedback'] as const) {
      expect(await readReport(id, report)).toMatchObject({ code: 'provider.parser_failed' });
    }
    const c = await card(id);
    expect(c?.failedAt).toEqual(NOW);
    expect(c?.health?.metrics.late_shipment_rate.value).toBe(1.2);
    const { rows } = await root.query<{ kind: string }>(
      `SELECT record_kind AS kind FROM app.platform_notifications
        WHERE type = 'platform.report_failure' ORDER BY record_kind`,
    );
    expect(rows.map((r) => r.kind)).toEqual([
      'parser_amazon_seller_feedback',
      'parser_amazon_seller_performance',
    ]);
    // The next good report clears it.
    scenarios.clear();
    await readReport(id, 'health');
    expect((await card(id))?.failedAt).toBeNull();
  });

  it('[HLT-4] a report Amazon could not build is asked for anew on the next try; a cancelled one ends the day', async () => {
    const { id, seller } = await connect();
    await run(id, 'health');
    scenarios.set('amazon', seller, 'report_fatal');
    expect(await run(id, 'health')).toMatchObject({ code: 'report_failed' });
    expect((await card(id))?.failedAt).toEqual(NOW);
    scenarios.clear();
    calls.length = 0;
    await run(id, 'health');
    expect(calls).toContain('reports.createReport');
    scenarios.set('amazon', seller, 'report_cancelled');
    expect(await run(id, 'health')).toEqual({ report: 'none' });
  });

  it('[HLT-4] a report Amazon keeps failing is asked for twice a day at most, then the job ends', async () => {
    const { id, seller } = await connect();
    scenarios.set('amazon', seller, 'report_fatal');
    await run(id, 'health');
    expect(await run(id, 'health')).toMatchObject({ code: 'report_failed' });
    await run(id, 'health');
    expect(await run(id, 'health')).toMatchObject({
      name: 'PermanentJobError',
      code: 'amazon.report_failed',
    });
    // Never built counts the same.
    const slow = await connect();
    const morning = Date.parse(`${TODAY}T01:00:00.000Z`) + 86_400_000;
    for (const hours of [0, 7]) {
      clock = new Date(morning + hours * 3_600_000);
      expect(await run(slow.id, 'health')).toBeInstanceOf(GovernorWait);
    }
    clock = new Date(morning + 14 * 3_600_000);
    expect(await run(slow.id, 'health')).toMatchObject({ code: 'amazon.report_failed' });
    // The next day's job asks again.
    clock = new Date(morning + 24 * 3_600_000);
    expect(await run(slow.id, 'health')).toBeInstanceOf(GovernorWait);
  });

  it('[HLT-1] a report Amazon has not built in 6 hours is given up for a new one', async () => {
    const { id } = await connect();
    await run(id, 'health');
    calls.length = 0;
    clock = new Date(NOW.getTime() + 7 * 3_600_000);
    expect(await run(id, 'health')).toBeInstanceOf(GovernorWait);
    expect(calls).toContain('reports.createReport');
  });

  it('[AMZ-6] nothing is asked for an account whose first call has not confirmed it', async () => {
    const { id } = await connect();
    await root.query(
      `UPDATE app.amazon_accounts SET checked_at = NULL WHERE channel_account_id = $1`,
      [id],
    );
    expect(await run(id, 'health')).toEqual({ skipped: 'disconnected' });
    expect(calls).toEqual([]);
  });
});
