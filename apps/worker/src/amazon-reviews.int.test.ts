import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AmazonReviewRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  migrateMain,
  NotificationRepository,
  OutboundWriteRepository,
  Tenancy,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import {
  AccessTokenCache,
  ProviderHttp,
  RateLimited,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import { GovernorWait, type PreparingJob } from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { amazonReviewHandler } from './amazon-reviews.ts';
import { gateAmazonAccounts } from './amazon.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
const NOW = new Date('2026-12-20T09:00:00.000Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const LOOK = 'solicitations.getSolicitationActionsForOrder';
const ASK = 'solicitations.createProductReviewAndSellerFeedbackSolicitation';

/** T-1802 in the worker, against the Amazon mock: at most one review request per order, ever. */
describe('Amazon review requests (CS-5, SAFE-2, SAFE-3)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let credentials: AccountCredentials;
  let amazon: AmazonAccountRepository;
  let reviews: AmazonReviewRepository;
  let company = '';
  let clock = NOW;
  let made = 0;
  /** What the next governor admission for an API answers, once. */
  let hold: string | undefined;
  let beforeAsk: (() => Promise<void>) | undefined;
  /** Set: a 429 is tried once more, after this, as the governor's backoff does. */
  let beforeRetry: (() => Promise<void>) | undefined;
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const A = randomUUID();
  const calls: string[] = [];
  const count = (api: string) => calls.filter((c) => c === api).length;
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);

  const run = async (id: string) => {
    const job: PreparingJob<Record<string, never>> = {
      jobId: randomUUID(),
      envelope: {
        workspace_id: A,
        channel_account_id: id,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'amazon.review_requests',
        payload: {},
      },
      payload: {},
      attempt: 1,
      progress: () => Promise.resolve(),
    };
    const writes = new OutboundWriteRepository(db.db);
    return amazonReviewHandler({
      ports,
      adapter: () =>
        Promise.resolve(
          createAmazonAdapter({
            http,
            clientId: new Secret('synthetic-client-id'),
            clientSecret: new Secret('synthetic-client-secret'),
          }),
        ),
      reviews,
      gate: (ctx, account) => writes.gate(ctx, account),
      logger,
    })
      .prepare(job)
      .catch((err: unknown) => err);
  };
  const connect = async (settings = { enabled: true, excludedSkus: [] as string[] }) => {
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
    const account = { channelAccountId: id, companyId: company };
    await inA((c) => amazon.authorise(c, { ...account, sellingPartnerId }, NOW));
    await inA((c) => amazon.confirm(c, id, NOW, NOW));
    await inA((c) => reviews.put(c, account, settings, NOW));
    return { id, seller: refresh.reveal() };
  };
  /** An order of the account promised for delivery from `from` to `to` (days from now). */
  const order = async (
    account: string,
    o: { from?: number; to?: number; status?: string; sku?: string } = {},
  ) => {
    made += 1;
    const id = randomUUID();
    const ref = `026-0000000-${String(made).padStart(7, '0')}`;
    await root.query(
      `INSERT INTO app.orders
         (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
          pii_subject, status, raw_status, placed_at, source_updated_at, tax_point_date,
          goods_pence, gross_pence, stock_moves, deliver_from, deliver_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'amazon', 'amazon', $4::uuid, $5::text, $5::text, $6, 'x', $7, $7,
               '2026-12-01', 100, 100, false, $8, $9, now(), now())`,
      [
        A,
        id,
        company,
        account,
        ref,
        o.status ?? 'dispatched',
        day(-20),
        day(o.from ?? -10),
        day(o.to ?? -8),
      ],
    );
    await root.query(
      `INSERT INTO app.order_lines
         (workspace_id, id, company_id, order_id, line_no, external_line_id, external_sku, quantity,
          unit_gross_pence, line_gross_pence, provisional_rate_bp, stored_unmapped, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 1, 'L1', $4, 1, 100, 100, 2000, false, now())`,
      [A, company, id, o.sku ?? 'SKU-1'],
    );
    return id;
  };
  /** An order's stored result, and whether a request for it was ever sent. */
  const result = async (orderId: string) => {
    const { rows } = await root.query<{ state: string; asked: boolean }>(
      `SELECT state, requested_at IS NOT NULL AS asked FROM app.amazon_solicitations
        WHERE order_id = $1`,
      [orderId],
    );
    return rows[0] === undefined ? undefined : [rows[0].state, rows[0].asked];
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    reviews = new AmazonReviewRepository(db.db);
    http = new ProviderHttp({
      mode: 'mock',
      mocksUrl: await mock.listen({ host: '127.0.0.1', port: 0 }),
    });
    const connections = new ConnectionRepository(db.db, { environment: 'mock' });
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
        admit: async ({ api }) => {
          if (hold === api) {
            hold = undefined;
            return { ok: false, retryAt: new Date(clock.getTime() + 1_000) };
          }
          if (api === ASK) {
            const act = beforeAsk;
            beforeAsk = undefined;
            await act?.();
          }
          calls.push(api);
          return { ok: true, usageRecorded: false };
        },
        run: async (_input, fn) => {
          try {
            return await fn();
          } catch (err) {
            const act = beforeRetry;
            beforeRetry = undefined;
            if (!(err instanceof RateLimited) || act === undefined) throw err;
            await act();
            return fn();
          }
        },
      },
      now: () => clock,
    };
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Amazon reviews test' }),
    );
    company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Rev Ltd',
        tradingName: 'Rev',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  });

  beforeEach(() => {
    clock = NOW;
    calls.length = 0;
    hold = undefined;
    beforeAsk = undefined;
    beforeRetry = undefined;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[CS-5] one request per order, ever: sent once, and never again on any later day', async () => {
    const { id } = await connect();
    const o = await order(id);
    expect(await run(id)).toEqual({ sent: 1, notEligible: 0, refused: 0 });
    expect(await result(o)).toEqual(['sent', true]);
    for (const later of [0, 1, 5]) {
      clock = day(later);
      expect(await run(id)).toEqual({ sent: 0, notEligible: 0, refused: 0 });
    }
    expect([count(LOOK), count(ASK)]).toEqual([1, 1]);
  });

  it('[CS-5] a lost answer is an error and is never sent again: the buyer may have been asked', async () => {
    const { id, seller } = await connect();
    const o = await order(id);
    scenarios.set('amazon', seller, 'lost_answer');
    expect(await run(id)).toMatchObject({ name: 'ProviderUnavailable' });
    expect(await result(o)).toEqual(['error', true]);
    scenarios.clear();
    for (const later of [0, 1]) {
      clock = day(later);
      await run(id);
    }
    expect(count(ASK)).toBe(1);
    expect(await result(o)).toEqual(['error', true]);
  });

  it('[CS-5] two jobs at once send one request', async () => {
    const { id } = await connect();
    const o = await order(id);
    // The second job runs to its end just before the first one sends.
    beforeAsk = async () => {
      expect(await run(id)).toMatchObject({ sent: 1 });
    };
    expect(await run(id)).toMatchObject({ sent: 0 });
    expect(await result(o)).toEqual(['sent', true]);
    const second = await inA((c) => reviews.claim(c, id, o, '2026-12-20', NOW));
    expect(second).toBe(false);
  });

  it('[CS-5] the days: from 5 after the earliest delivery day to 30 after the latest, both included', async () => {
    const { id } = await connect();
    const early = await order(id, { from: -4, to: -2 });
    const first = await order(id, { from: -5, to: -2 });
    const last = await order(id, { from: -33, to: -30 });
    const over = await order(id, { from: -34, to: -31 });
    expect(await run(id)).toMatchObject({ sent: 2 });
    expect(await Promise.all([early, first, last, over].map(result))).toEqual([
      undefined,
      ['sent', true],
      ['sent', true],
      undefined,
    ]);
  });

  it('[CS-5] never an order that was cancelled, fully refunded, returned or not sent out, nor one with an excluded SKU', async () => {
    const { id } = await connect({ enabled: true, excludedSkus: ['SKU-NO'] });
    for (const status of ['cancelled', 'refunded', 'returned', 'awaiting_dispatch']) {
      await order(id, { status });
    }
    await order(id, { sku: 'SKU-NO' });
    expect(await run(id)).toEqual({ sent: 0, notEligible: 0, refused: 0 });
    expect(calls).not.toContain(LOOK);
    const partly = await order(id, { status: 'partly_refunded' });
    await run(id);
    expect(await result(partly)).toEqual(['sent', true]);
  });

  it('[CS-5] switched off, and an account with no settings, ask nothing', async () => {
    const { id } = await connect({ enabled: false, excludedSkus: [] });
    await order(id);
    expect(await run(id)).toEqual({ sent: 0, notEligible: 0, refused: 0 });
    await root.query('DELETE FROM app.amazon_review_settings WHERE channel_account_id = $1', [id]);
    expect(await run(id)).toEqual({ sent: 0, notEligible: 0, refused: 0 });
    expect(calls).not.toContain(LOOK);
  });

  it('[CS-5] not eligible today is looked at once a day, and sent when Amazon allows it', async () => {
    const { id, seller } = await connect();
    const o = await order(id);
    scenarios.set('amazon', seller, 'review_not_eligible');
    expect(await run(id)).toEqual({ sent: 0, notEligible: 1, refused: 0 });
    await run(id);
    expect([count(LOOK), count(ASK)]).toEqual([1, 0]);
    expect(await result(o)).toEqual(['not_eligible', false]);
    scenarios.clear();
    clock = day(1);
    expect(await run(id)).toMatchObject({ sent: 1 });
    expect(await result(o)).toEqual(['sent', true]);
  });

  it('[CS-5] a request Amazon refused was not sent: an error today, asked again tomorrow, and the others go on', async () => {
    const { id, seller } = await connect();
    const [o, other] = [await order(id), await order(id)];
    scenarios.set('amazon', seller, 'review_rejected', 1);
    expect(await run(id)).toEqual({ sent: 1, notEligible: 0, refused: 1 });
    expect((await Promise.all([o, other].map(result))).map((r) => r?.join())).toEqual(
      expect.arrayContaining(['error,false', 'sent,true']),
    );
    clock = day(1);
    expect(await run(id)).toMatchObject({ sent: 1 });
  });

  it('[CS-5][AMZ-12] without the role every call is refused: it stops after 5, and the account stays connected', async () => {
    const { id, seller } = await connect();
    for (let i = 0; i < 7; i += 1) await order(id);
    scenarios.set('amazon', seller, 'solicitations_refused');
    expect(await run(id)).toEqual({ sent: 0, notEligible: 0, refused: 5 });
    expect(count(LOOK)).toBe(5);
    const { rows } = await root.query<{ failures: string; reauth: Date | null }>(
      `SELECT auth_failures AS failures, needs_reauth_at AS reauth FROM app.channel_accounts
        WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([{ failures: '0', reauth: null }]);
  });

  it('[CS-5][RL-1] a hold before the request leaves the order free, and the next run goes on with it', async () => {
    const { id } = await connect();
    const o = await order(id);
    hold = ASK;
    expect(await run(id)).toBeInstanceOf(GovernorWait);
    expect(await result(o)).toBeUndefined();
    expect(await run(id)).toMatchObject({ sent: 1 });
  });

  it('[SAFE-2][SAFE-3] the switches are read just before each request: a pause in between sends nothing', async () => {
    const { id } = await connect();
    const o = await order(id);
    const pause = (on: boolean) =>
      root.query(
        `UPDATE app.channel_accounts SET paused_at = CASE WHEN $2 THEN now() END WHERE id = $1`,
        [id, on],
      );
    // Turned on after Amazon said yes, just before the request.
    beforeAsk = async () => {
      await pause(true);
    };
    expect(await run(id)).toEqual({ held: 'kill_switch' });
    expect(await result(o)).toBeUndefined();
    calls.length = 0;
    expect(await run(id)).toEqual({ held: 'kill_switch' });
    expect(calls).not.toContain(LOOK);
    await pause(false);
    expect(await run(id)).toMatchObject({ sent: 1 });
  });

  it('[PLAT-2] an archived workspace asks for no review', async () => {
    const { id } = await connect();
    const o = await order(id);
    const become = (status: string) =>
      root.query(
        `UPDATE app.workspaces w SET status = $2 FROM app.channel_accounts c
          WHERE c.id = $1 AND w.id = c.workspace_id`,
        [id, status],
      );
    await become('archived');
    try {
      expect(await run(id)).toEqual({ held: 'closed' });
    } finally {
      await become('active');
    }
    expect(calls).not.toContain(LOOK);
    expect(await result(o)).toBeUndefined();
  });

  it('[SAFE-2][RL-1] a request tried again after a 429 reads the switches again', async () => {
    const { id, seller } = await connect();
    const o = await order(id);
    const storm = () => {
      scenarios.set('amazon', seller, 'rate_limit_storm', 1);
      return Promise.resolve();
    };
    beforeAsk = storm;
    beforeRetry = async () => {
      await root.query('UPDATE app.channel_accounts SET paused_at = now() WHERE id = $1', [id]);
    };
    expect(await run(id)).toEqual({ held: 'kill_switch' });
    // Nothing went out, so the order is free again.
    expect(await result(o)).toEqual(['error', false]);
    await root.query('UPDATE app.channel_accounts SET paused_at = NULL WHERE id = $1', [id]);
    clock = day(1);
    beforeAsk = storm;
    beforeRetry = () => Promise.resolve();
    expect(await run(id)).toMatchObject({ sent: 1 });
    expect(await result(o)).toEqual(['sent', true]);
  });

  it('[CS-5] switched off just before a request: it is not sent', async () => {
    const { id } = await connect();
    const o = await order(id);
    beforeAsk = () =>
      inA((c) =>
        reviews.put(
          c,
          { channelAccountId: id, companyId: company },
          { enabled: false, excludedSkus: [] },
          NOW,
        ),
      );
    expect(await run(id)).toMatchObject({ sent: 0 });
    expect(await result(o)).toBeUndefined();
  });

  it('[AMZ-6][AMZ-13] nothing is asked for an account that is not in use', async () => {
    const { id } = await connect();
    await order(id);
    await inA((c) => amazon.startDeletion(c, id, 'disconnected', NOW));
    expect(await run(id)).toEqual({ skipped: 'disconnected' });
    expect(calls).toEqual([]);
  });
});
