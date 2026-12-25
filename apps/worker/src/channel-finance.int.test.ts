import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AppSecretStore,
  AuthStore,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  EbayBudgetRepository,
  EbaySigningKeyStore,
  migrateMain,
  NotificationRepository,
  PlatformKeys,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { EbayGovernor } from '@omnibridge/governor-ebay';
import { createLogger } from '@omnibridge/logger';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  AuthFailed,
  ProviderHttp,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import { GovernorWait } from '@omnibridge/queue';
import {
  scanDatabaseForMarkers,
  startRoleCluster,
  TOKEN_MARKER,
  type RoleCluster,
} from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gateAmazonAccounts } from './amazon.ts';
import {
  financeReadHandler,
  makeEbaySigningKey,
  watchEbaySigningKey,
  type FinanceReadDeps,
} from './channel-finance.ts';

const HOUR_MS = 3_600_000;
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => (lines.push(line), true) },
});
const money = (value: string) => ({ value, currency: 'GBP' });

/** T-1701 in the worker, against the mock channels: fees, payouts and eBay's signing key. */
describe('channel fees and payouts in the worker (FEE-1, FEE-4, EBAY-6)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let webDb: MainDbHandle;
  let tenancy: Tenancy;
  let finance: ChannelFinanceRepository;
  let amazon: AmazonAccountRepository;
  let credentials: AccountCredentials;
  let ports: Omit<SyncPorts, 'cursors'>;
  let keys: EbaySigningKeyStore;
  let webKeys: EbaySigningKeyStore;
  let secrets: AppSecretStore;
  let webSecrets: AppSecretStore;
  let http: ProviderHttp;
  let mockUrl = '';
  let company = '';
  let clock = new Date();
  /** Set: the governor says wait at this call, counted from 1. */
  let holdAt: number | undefined;
  /** Set: every other call is held for this long, as an empty Amazon bucket does. */
  let shortHolds: number | undefined;
  const slept: number[] = [];
  const calls: string[] = [];
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const W = randomUUID();
  const operator = randomUUID();
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W }, fn);
  const app = {
    clientId: new Secret('synthetic-client-id'),
    clientSecret: new Secret('synthetic-client-secret'),
  };
  const ebay = () => Promise.resolve(createEbayAdapter({ http, ...app, pageSize: 2 }));

  const read = (id: string, other: Partial<FinanceReadDeps> = {}) => {
    const handler = financeReadHandler({
      ports,
      amazon: () => Promise.resolve(createAmazonAdapter({ http, ...app })),
      ebay,
      signingKey: () => secrets.get('ebay.signing_key'),
      finance,
      notifier: ports.notifier,
      logger,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      ...other,
    });
    return handler
      .prepare({
        jobId: randomUUID(),
        envelope: {
          workspace_id: W,
          channel_account_id: id,
          idempotency_key: randomUUID(),
          attempt: 1,
          type: 'finance.read',
          payload: {},
        },
        payload: {},
        attempt: 1,
        progress: () => Promise.resolve(),
      })
      .catch((err: unknown) => err);
  };
  const makeKey = () =>
    makeEbaySigningKey({
      keys,
      ebay,
      reserve: (api) => new EbayGovernor(new EbayBudgetRepository(db.db)).reserveApp(api),
      logger,
      now: () => clock,
    });
  const connect = async (provider: 'amazon' | 'ebay') => {
    const id = await inW((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider,
        displayName: `${provider} account`,
      }),
    );
    const refresh = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    await inW((c) => credentials.replace(c, id, provider, refresh));
    if (provider === 'amazon') {
      const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
      const ids = { channelAccountId: id, companyId: company, sellingPartnerId };
      await inW((c) => amazon.authorise(c, ids, clock));
      await inW((c) => amazon.confirm(c, id, clock, clock));
    }
    return { id, seller: refresh.reveal() };
  };
  const post = async (channel: 'amazon' | 'ebay', body: object) => {
    const res = await fetch(`${mockUrl}/_mock/${channel}/finances`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(204);
  };
  const page = { offset: 0, limit: 50 };
  const fees = (id: string) =>
    inW((c) => finance.listFees(c, { channelAccountId: id }, page)).then((r) =>
      r.items.map((f) => [f.feeType.code, Number(f.gross)]).sort(),
    );
  const payouts = (id: string) =>
    inW((c) => finance.listPayouts(c, { channelAccountId: id }, page)).then((r) => r.items);
  const source = async (id: string) =>
    (await inW((c) => finance.sources(c))).find((s) => s.channelAccountId === id);
  const rowCount = async (id: string) =>
    Number(
      (
        await root.query<{ n: string }>(
          'SELECT count(*) AS n FROM app.channel_entries WHERE channel_account_id = $1',
          [id],
        )
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    webDb = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
    tenancy = new Tenancy(db.db);
    finance = new ChannelFinanceRepository(db.db, { now: () => clock });
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: mockUrl });
    const keyring = parseKeyring('secrets', generateKekLine(1));
    const workerKeys = new PlatformKeys(new AuthStore(db.db), keyring);
    const appKeys = new PlatformKeys(new AuthStore(webDb.db), keyring);
    // Web makes the platform key with the first app secret an operator sets.
    await appKeys.current();
    keys = new EbaySigningKeyStore(db.db, workerKeys);
    webKeys = new EbaySigningKeyStore(webDb.db, appKeys);
    secrets = new AppSecretStore(db.db, workerKeys);
    webSecrets = new AppSecretStore(webDb.db, appKeys);
    const connections = new ConnectionRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({ keyring, logger, environment: 'mock' }),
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
          if (shortHolds !== undefined && calls.length % 2 === 0) {
            const retryAt = new Date(clock.getTime() + shortHolds);
            return Promise.resolve({ ok: false as const, retryAt });
          }
          return Promise.resolve(
            calls.length === holdAt
              ? { ok: false as const, retryAt: new Date(clock.getTime() + HOUR_MS) }
              : { ok: true as const, usageRecorded: false },
          );
        },
        run: (_input, fn) => fn(),
      },
      now: () => clock,
    };
    await tenancy.run({ workspaceId: W, companyIds: [], userId: operator }, async (c) => {
      await new WorkspaceRepository(db.db).create(c, { name: 'Channel finance test' });
      await new UserRepository(db.db).create(c, {
        id: operator,
        email: `${operator}@example.test`,
        name: 'Operator',
      });
    });
    await root.query('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator]);
    await root.query(
      `INSERT INTO app.user_auth (user_id, password_hash, password_set_at, totp_secret,
                                  totp_key_version, mfa_confirmed_at)
       VALUES ($1, '$argon2id$synthetic', now(), '\\x00', 1, now())`,
      [operator],
    );
    company = await inW((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Fin Ltd',
        tradingName: 'Fin',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  }, 300_000);

  beforeEach(() => {
    clock = new Date();
    calls.length = 0;
    holdAt = undefined;
    shortHolds = undefined;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await webDb.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[EBAY-6] eBay’s money is not read before the signing key is there', async () => {
    const { id } = await connect('ebay');
    expect(await read(id)).toEqual({ skipped: 'no_signing_key' });
    expect(calls).toEqual([]);
    expect(await makeKey()).toBe('none');
  });

  it('[EBAY-6][EBAY-8][PLAT-4] the worker makes the key an operator asks for; web never gets it', async () => {
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(true);
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(false);
    expect((await webKeys.status(operator)).request?.state).toBe('waiting');
    expect(await makeKey()).toBe('made');
    const status = await webKeys.status(operator);
    expect(status).toMatchObject({ request: { state: 'made', errorCode: null }, next: null });
    const years = ((status.current?.expiresAt.getTime() ?? 0) - clock.getTime()) / 31_536_000_000;
    expect(years).toBeCloseTo(3, 1);

    // Both calls are in eBay's daily budget.
    const { rows } = await root.query<{ api: string; calls: string }>(
      'SELECT api, calls FROM app.ebay_budget_daily ORDER BY api',
    );
    expect(rows).toEqual([
      { api: 'developer.key_management', calls: '1' },
      { api: 'identity.app_token', calls: '1' },
    ]);

    // Web sees that it is there and since when, and nothing more.
    expect(await webSecrets.setAt('ebay.signing_key')).toEqual(clock);
    await expect(webSecrets.get('ebay.signing_key')).rejects.toThrow('may not read');
    await expect(
      webSecrets.set(operator, 'ebay.signing_key', 'next', new Secret('typed in'), clock, null),
    ).rejects.toThrow('only the worker');
    const key = await secrets.get('ebay.signing_key');
    const parsed = JSON.parse(key?.reveal() ?? '{}') as Record<string, string>;
    const parts = Object.values(parsed).filter((v) => v.length > 20);
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) expect(lines.join('\n')).not.toContain(part);

    // A later key waits as the next one until an operator promotes it.
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(true);
    expect(await makeKey()).toBe('made');
    expect((await webKeys.status(operator)).next).not.toBeNull();
    expect((await secrets.get('ebay.signing_key'))?.reveal()).toBe(key?.reveal());
  });

  it('[EBAY-6][EBAY-8] two runs at once have eBay make one key; a run that died is taken over', async () => {
    const reserved = () =>
      root
        .query<{ calls: string }>(
          "SELECT calls FROM app.ebay_budget_daily WHERE api = 'developer.key_management'",
        )
        .then((r) => Number(r.rows[0]?.calls));
    const before = await reserved();
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(true);
    expect((await Promise.all([makeKey(), makeKey()])).sort()).toEqual(['made', 'none']);
    expect(await reserved()).toBe(before + 1);

    // A worker takes the request and dies: another one gets it after 10 minutes, not before.
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(true);
    const claimed = await keys.claim(clock);
    expect(claimed).toBeDefined();
    clock = new Date(clock.getTime() + 9 * 60_000);
    expect(await makeKey()).toBe('none');
    clock = new Date(clock.getTime() + 60_000);
    expect(await makeKey()).toBe('made');
    expect((await webKeys.status(operator)).request?.state).toBe('made');
  });

  it('[EBAY-6][NTF-1] admins are reminded 30, 15 and 7 days before the key ends, until a new one is in use', async () => {
    const end = (await webKeys.status(operator)).current?.expiresAt.getTime() ?? 0;
    const open = async () =>
      (
        await root.query<{ record_id: string }>(
          `SELECT record_id FROM app.platform_notifications
            WHERE type = 'platform.ebay_signing_key_ends' AND resolved_at IS NULL
            ORDER BY record_id`,
        )
      ).rows.map((r) => r.record_id);
    const watch = (daysBefore: number) =>
      watchEbaySigningKey({
        keys,
        notifier: ports.notifier as Notifier,
        now: new Date(end - daysBefore * 24 * HOUR_MS),
      });
    expect(await watch(31)).toEqual({ reminders: 0 });
    expect(await open()).toEqual([]);
    await watch(30);
    await watch(29);
    expect(await open()).toEqual(['30']);
    await watch(-1);
    expect(await open()).toEqual(['15', '30', '7']);
    // The next key, promoted, has 3 years again.
    expect(await webSecrets.promote(operator, 'ebay.signing_key', clock, null)).toBe(true);
    await watch(400);
    expect(await open()).toEqual([]);
  });

  it('[EBAY-6][INT-4] a disabled keyset is “eBay refused”, not wrong app keys', async () => {
    expect(await webKeys.request(operator, randomUUID(), clock, null)).toBe(true);
    const forbidden = createEbayAdapter({
      http: {
        base: () => new URL('https://apiz.ebay.com/'),
        request: () => Promise.resolve(new Response('{}', { status: 403 })),
      } as unknown as ProviderHttp,
      ...app,
    });
    expect(
      await makeEbaySigningKey({
        keys,
        ebay: async () => ({
          ...(await ebay()),
          createSigningKey: (token) => forbidden.createSigningKey(token),
        }),
        reserve: () => Promise.resolve(true),
        logger,
        now: () => clock,
      }),
    ).toBe('failed');
    expect((await webKeys.status(operator)).request).toMatchObject({
      state: 'failed',
      errorCode: 'ebay_refused',
    });
  });

  it('[FEE-1][INT-4] a key that cannot be opened shows as failing, and is no fault of the account', async () => {
    const { id } = await connect('ebay');
    for (const signingKey of [
      () => Promise.resolve(new Secret('not a key')),
      () => Promise.reject(new Error('the seal does not open')),
    ]) {
      expect(await read(id, { signingKey })).toBeInstanceOf(Error);
      expect(await source(id)).toMatchObject({ failing: true, reconnect: false, lastReadAt: null });
    }
    expect(calls).toEqual([]);
    expect(await read(id)).toMatchObject({ added: 5 });
    expect(await source(id)).toMatchObject({ failing: false });
  });

  it('[FEE-1][INT-4] a 401 for a token eBay has just given is no sign-in failure, whatever its words', async () => {
    const { id } = await connect('ebay');
    const says401 = async () => ({
      ...(await ebay()),
      financeTransactions: () => Promise.reject(new AuthFailed('ebay', false)),
    });
    for (let i = 0; i < 4; i += 1)
      expect(await read(id, { ebay: says401 })).toMatchObject({ code: 'signed_call_refused' });
    expect(await source(id)).toMatchObject({ failing: true, reconnect: false });
    // A token eBay will not give is still a sign-in failure: three in an hour ask to connect again.
    ports.tokens.invalidate(id);
    const noToken = async () => ({
      ...(await ebay()),
      authenticate: () => Promise.reject(new AuthFailed('ebay', false)),
    });
    for (let i = 0; i < 3; i += 1) await read(id, { ebay: noToken });
    expect(await source(id)).toMatchObject({ reconnect: true });
  });

  it('[FEE-1][FEE-4][FIN-4] both channels: every fee and payout once, however often it is read', async () => {
    const one = await connect('ebay');
    const two = await connect('amazon');
    expect(await read(one.id)).toMatchObject({ added: 5 });
    expect(await read(two.id)).toMatchObject({ added: 3 });
    expect(await fees(one.id)).toEqual([
      ['AD_FEE', 120],
      ['FINAL_VALUE_FEE', 270],
      ['FINAL_VALUE_FEE_FIXED_PER_ORDER', 30],
      ['SHIPPING_LABEL', 360],
    ]);
    expect(await fees(two.id)).toEqual([
      ['Commission', 360],
      ['Subscription', 3000],
    ]);
    // FEE-4: what the channel paid is what its rows add up to, with Amazon's opening balance.
    expect(await payouts(one.id)).toMatchObject([
      { state: 'paid', net: 1220n, grossSales: 2000n, fees: -780n, unexplained: 0n },
    ]);
    expect(await payouts(two.id)).toMatchObject([
      { state: 'paid', net: -860n, grossSales: 2000n, reserves: 500n, unexplained: 0n },
    ]);
    expect(await source(one.id)).toMatchObject({ failing: false, reconnect: false });

    clock = new Date(clock.getTime() + 6 * HOUR_MS);
    expect(await read(one.id)).toMatchObject({ added: 0 });
    expect(await read(two.id)).toMatchObject({ added: 0 });
    expect([await rowCount(one.id), await rowCount(two.id)]).toEqual([5, 3]);
  });

  it('[FIN-4][DP-5] no buyer, memo or bank detail of a channel reaches db-main or a log', async () => {
    expect(await scanDatabaseForMarkers(cluster)).toEqual([]);
    expect(lines.filter((l) => l.includes('PIIMARK') || l.includes(TOKEN_MARKER))).toEqual([]);
  });

  it('[FEE-1][RL-2] a wait for the rate limit goes on from the last day stored, and is no failure', async () => {
    const { id } = await connect('ebay');
    // The first windows are stored, then the governor says wait.
    holdAt = 6;
    expect(await read(id)).toBeInstanceOf(GovernorWait);
    expect(await source(id)).toMatchObject({ failing: false, lastReadAt: null });
    const before = await inW((c) =>
      finance.position(
        c,
        { channelAccountId: id, companyId: company, provider: 'ebay' },
        clock,
        90 * 24 * HOUR_MS,
      ),
    );
    expect(before.readTo.getTime()).toBeGreaterThan(before.historyFrom.getTime());
    holdAt = undefined;
    const first = calls.length;
    expect(await read(id)).toMatchObject({ added: 5 });
    const whole = await connect('ebay');
    const second = calls.length;
    await read(whole.id);
    expect(second - first).toBeLessThan(calls.length - second);
  });

  it('[FEE-1][RL-1] an Amazon payout longer than the bucket’s burst is read to its end in one run', async () => {
    const { id, seller } = await connect('amazon');
    const group = 'LONG-GROUP';
    const day = (n: number) => new Date(clock.getTime() - n * 24 * HOUR_MS).toISOString();
    // Three pages of the mock (100 rows each).
    await post('amazon', {
      account: seller,
      transactions: Array.from({ length: 250 }, (_, i) => ({
        transactionId: `LONG-${String(i)}`,
        transactionType: 'ServiceFee',
        transactionStatus: 'RELEASED',
        postedDate: day(5),
        totalAmount: { currencyCode: 'GBP', currencyAmount: -1 },
        relatedIdentifiers: [
          { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: group },
        ],
      })),
      payouts: [
        {
          FinancialEventGroupId: group,
          ProcessingStatus: 'Closed',
          FundTransferStatus: 'Succeeded',
          OriginalTotal: { CurrencyCode: 'GBP', CurrencyAmount: -250 },
          FundTransferDate: day(2),
          FinancialEventGroupStart: day(16),
          FinancialEventGroupEnd: day(2),
        },
      ],
    });
    shortHolds = 2_000;
    slept.length = 0;
    expect(await read(id)).toMatchObject({ added: 250 });
    expect(slept.length).toBeGreaterThan(10);
    expect(new Set(slept)).toEqual(new Set([2_000]));
    expect(await payouts(id)).toMatchObject([{ net: -25_000n, unexplained: 0n }]);
    // A long hold still ends the run, to go on later.
    shortHolds = HOUR_MS;
    expect(await read(id)).toBeInstanceOf(GovernorWait);
  });

  it('[EBAY-6][INT-4] an ended signing key is no key: nothing is asked of eBay', async () => {
    const { id } = await connect('ebay');
    expect([await webKeys.ready(clock), await keys.claim(clock)]).toEqual([true, undefined]);
    const today = clock;
    clock = new Date(today.getTime() + 4 * 365 * 24 * HOUR_MS);
    const before = calls.length;
    expect(await read(id)).toEqual({ skipped: 'no_signing_key' });
    expect(calls.length).toBe(before);
    expect(await webKeys.ready(clock)).toBe(false);
    clock = today;
  });

  it('[FEE-1][INT-4] eBay refusing its money asks nobody to connect the account again', async () => {
    const { id } = await connect('ebay');
    // A key eBay does not know: its signature is refused with a 403.
    const refused = financeReadHandler({
      ports,
      amazon: () => Promise.reject(new Error('not Amazon')),
      ebay: async () => {
        const adapter = await ebay();
        return {
          ...adapter,
          financeTransactions: (access, _key, which, next) =>
            adapter.financeTransactions(access, { headers: () => ({}) } as never, which, next),
        };
      },
      signingKey: () => secrets.get('ebay.signing_key'),
      finance,
      notifier: ports.notifier,
      logger,
    });
    const result = await refused
      .prepare({
        jobId: randomUUID(),
        envelope: {
          workspace_id: W,
          channel_account_id: id,
          idempotency_key: randomUUID(),
          attempt: 1,
          type: 'finance.read',
          payload: {},
        },
        payload: {},
        attempt: 1,
        progress: () => Promise.resolve(),
      })
      .catch((err: unknown) => err);
    expect(result).toBeInstanceOf(Error);
    expect(await source(id)).toMatchObject({ failing: true, reconnect: false });
    // The next read that works clears it.
    expect(await read(id)).toMatchObject({ added: 5 });
    expect(await source(id)).toMatchObject({ failing: false });
  });

  it('[INT-5][FIN-1] money that is not in pounds is counted in one notice, never dropped quietly', async () => {
    const { id, seller } = await connect('ebay');
    await post('ebay', {
      account: seller,
      transactions: [
        {
          transactionId: 'MOCK-USD',
          transactionType: 'NON_SALE_CHARGE',
          transactionDate: new Date(clock.getTime() - 24 * HOUR_MS).toISOString(),
          bookingEntry: 'DEBIT',
          amount: { value: '2.00', currency: 'USD' },
          feeType: 'AD_FEE',
        },
        {
          transactionId: 'MOCK-GBP',
          transactionType: 'NON_SALE_CHARGE',
          transactionDate: new Date(clock.getTime() - 24 * HOUR_MS).toISOString(),
          bookingEntry: 'DEBIT',
          amount: money('1.00'),
          feeType: 'A_BRAND_NEW_FEE',
        },
      ],
      payouts: [],
    });
    expect(await read(id)).toMatchObject({ added: 1 });
    const { rows } = await root.query<{ params: object }>(
      `SELECT params FROM app.notifications
        WHERE channel_account_id = $1 AND type = 'finance.set_aside'`,
      [id],
    );
    expect(rows).toEqual([{ params: { count: 1, notGbp: 1, idTooLong: 0, unreadable: 0 } }]);
    // FEE-2: the new type claims no VAT and waits for a decision.
    const types = await inW((c) => finance.listFeeTypes(c, { undecided: true }));
    expect(types.items.map((t) => t.code)).toContain('A_BRAND_NEW_FEE');
  });
});
