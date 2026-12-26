import { randomUUID } from 'node:crypto';
import { addDays, londonDate, Notifier, type AdsEdit, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AdsAccountRepository,
  AdsChangeRepository,
  AdsDraftRepository,
  AdsEditRefused,
  AdsRuleEngine,
  AdsRuleRepository,
  AdsWarehouse,
  AmazonAccountRepository,
  AuditLog,
  CatalogueRepository,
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
  type AdsNewCampaignInput,
  type AdsRuleInput,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createAdsAdapter } from '@omnibridge/provider-ads';
import {
  AccessTokenCache,
  ProviderHttp,
  type OutboundPorts,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import {
  ADS_CAMPAIGNS,
  ADS_UK_PROFILE,
  buildMockServer,
  ScenarioStore,
} from '@omnibridge/provider-mocks';
import { OutboundQueue, type JobQueue } from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adsEditOperations } from './ads-edits.ts';
import {
  adsRuleCareHandler,
  adsRuleDryHandler,
  adsRuleRunHandler,
  sweepAdsRules,
} from './ads-rules.ts';
import { adsProfilesHandler, adsStructureHandler } from './ads.ts';
import { adsWatchHandler } from './ads-watch.ts';
import { ebayAccountPurgeHandler } from './ebay-termination.ts';
import { outboundSendHandler } from './outbound.ts';
import { workspaceEndAccountsHandler } from './platform-console.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
/** The mock starts campaigns from today on. */
const TODAY = londonDate(new Date());
const NOW = new Date(`${TODAY}T11:00:00.000Z`);
const HOUR = 3_600_000;

interface Shop {
  key: string;
  account: string;
  profile: string;
  listing: (sku: string) => Promise<string>;
}

/**
 * T-1902 (AD-2): edits and new campaigns from the repository to the Ads mock and back, on real
 * PostgreSQL through the outbound path. The mock counts what reached it. At the end the rules, whose
 * edits go the same way (T-1903: AD-3).
 */
describe('Edits and new campaigns at Amazon Ads (AD-2, SAFE-1, SAFE-2)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'> & Pick<OutboundPorts, 'governor'>;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let ads: AdsAccountRepository;
  let changes: AdsChangeRepository;
  let drafts: AdsDraftRepository;
  let outbound: OutboundQueue;
  let clock = NOW;
  const A = randomUUID();
  const user = randomUUID();
  const by = { userId: user };
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  /** Creates and updates the mock got, such as `create/campaigns`. */
  const reached: string[] = [];
  let onReached: (what: string) => Promise<void> = () => Promise.resolve();
  /** The same for a look, such as `query/campaigns`. */
  let onLook: (what: string) => Promise<void> = () => Promise.resolve();
  /** Writes whose job waits, in order. */
  const jobs: { writeId: string; account: string }[] = [];

  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);
  const adapter = () =>
    Promise.resolve(
      createAdsAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
        now: () => clock,
      }),
    );
  const job = <P extends object>(type: string, account: string, payload: P) => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: A,
      channel_account_id: account,
      idempotency_key: randomUUID(),
      attempt: 1,
      type,
      payload,
    },
    payload,
    attempt: 1,
    progress: () => Promise.resolve(),
  });

  /** An Ads account with the mock's UK profile, its lists read, linked to a seller account. */
  const shop = async (): Promise<Shop> => {
    const key = `${TOKEN_MARKER}${randomUUID()}`;
    const company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Ads Ltd',
        tradingName: 'Ads',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
    const [account, seller] = await inA(async (c) => {
      const accounts = new ChannelAccountRepository(db.db);
      const id = await accounts.create(c, {
        companyId: company,
        provider: 'amazon_ads',
        displayName: 'Adverts',
      });
      await credentials.replace(c, id, 'amazon_ads', new Secret(key));
      await ads.authorise(c, { channelAccountId: id, companyId: company }, clock);
      return [
        id,
        await accounts.create(c, {
          companyId: company,
          provider: 'amazon',
          displayName: 'Seller',
        }),
      ] as const;
    });
    await adsProfilesHandler({ ports, adapter, logger, ads }).prepare(
      job('ads.profiles', account, {}),
    );
    const { added } = await inA((c) =>
      ads.setProfiles(
        c,
        { actor: { kind: 'system' } },
        {
          channelAccountId: account,
          profiles: [{ amazonProfileId: ADS_UK_PROFILE, amazonAccountId: seller }],
          deleteRemoved: false,
        },
        clock,
      ),
    );
    const profile = added[0] ?? '';
    const listings = new Map<string, string>();
    await adsStructureHandler({
      ports,
      adapter,
      logger,
      ads,
      warehouse: new AdsWarehouse(db.db),
    }).prepare(job('ads.structure', account, { profile_id: profile }));
    return {
      key,
      account,
      profile,
      listing: async (sku) => {
        const known = listings.get(sku);
        if (known !== undefined) return known;
        const id = randomUUID();
        listings.set(sku, id);
        await root.query(
          `INSERT INTO app.listings (workspace_id, id, channel_account_id, provider, origin,
             external_sku, external_id, title, fulfilment, channel_qty, stock_mode, discovered_at,
             last_seen_at, updated_at)
           VALUES ($1, $2, $3, 'amazon', 'amazon', $4, 'A-' || $4, 'Item', 'mfn', 1, 'auto', now(),
                   now(), now())`,
          [A, id, seller, sku],
        );
        return id;
      },
    };
  };

  /** What the mock has now, read as the adapter reads it. */
  const atAmazon = async (s: Shop) => {
    const a = await adapter();
    const token = await a.authenticate(new Secret(s.key));
    return {
      campaign: async (by: { ids: string[] } | { name: string }) =>
        (await a.findCampaigns(token, ADS_UK_PROFILE, 'sponsored_products', by, undefined)).items,
      targets: async (adGroup: string, negative: boolean) =>
        (
          await a.findTargets(
            token,
            ADS_UK_PROFILE,
            { level: 'ad_group', parentIds: [adGroup], negative },
            undefined,
          )
        ).items,
      products: async (adGroup: string) =>
        (await a.findProductAds(token, ADS_UK_PROFILE, adGroup, undefined)).items,
      /** Somebody changes a campaign in Amazon's own console. */
      setBudget: async (id: string, pence: number) => {
        await a.updateCampaigns(token, ADS_UK_PROFILE, 'sponsored_products', [
          { id, budget: { period: 'daily', pence } },
        ]);
        reached.length = 0;
      },
    };
  };

  const one = async <T extends pg.QueryResultRow>(text: string, values: unknown[]) => {
    const { rows } = await root.query<T>(text, values);
    const [row] = rows;
    if (row === undefined) throw new Error(`no row: ${text}`);
    return row;
  };
  const campaignOf = (s: Shop, amazonId: string) =>
    one<{ id: string; state: string; budget: number }>(
      `SELECT id, state, budget_pence::int AS budget FROM app.ads_campaigns
        WHERE profile_id = $1 AND amazon_campaign_id = $2`,
      [s.profile, amazonId],
    );
  const adGroupOf = (s: Shop, amazonId: string) =>
    one<{ id: string; amazon: string; bid: number }>(
      `SELECT g.id, g.amazon_ad_group_id AS amazon, g.default_bid_pence::int AS bid
         FROM app.ads_ad_groups g JOIN app.ads_campaigns c ON c.id = g.campaign_id
        WHERE g.profile_id = $1 AND c.amazon_campaign_id = $2 ORDER BY g.id LIMIT 1`,
      [s.profile, amazonId],
    );
  const keywordOf = (s: Shop) =>
    one<{ id: string; amazon: string; bid: number; state: string }>(
      `SELECT t.id, t.amazon_target_id AS amazon, t.bid_pence::int AS bid, t.state
         FROM app.ads_targets t JOIN app.ads_campaigns c ON c.id = t.campaign_id
        WHERE t.profile_id = $1 AND c.amazon_campaign_id = $2 AND NOT t.negative
          AND t.kind = 'keyword' AND t.bid_pence IS NOT NULL AND t.state = 'enabled'
        ORDER BY t.amazon_target_id LIMIT 1`,
      [s.profile, ADS_CAMPAIGNS.manual],
    );

  const none = { pence: null, word: null };
  const money = (pence: number) => ({ pence, word: null });
  const word = (value: string) => ({ pence: null, word: value });
  const budget = (c: { id: string; budget: number }, to: number): AdsEdit => ({
    kind: 'campaign_budget',
    id: c.id,
    from: money(c.budget),
    to: money(to),
    text: null,
  });
  const keyword = (g: { id: string }, text: string, bid: number | null = null): AdsEdit => ({
    kind: 'keyword_add',
    id: g.id,
    from: none,
    to: { pence: bid, word: 'exact' },
    text,
  });

  const send = (edits: AdsEdit[], confirmed = true) =>
    inA((c) => changes.send(c, by, edits, { confirmed }));
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'sent',
      (err: unknown) => (err instanceof AdsEditRefused ? err.code : String(err)),
    );
  /** The next waiting job, as the worker runs it. */
  const work = async () => {
    const next = jobs.shift();
    if (next === undefined) throw new Error('no job waits');
    const handler = outboundSendHandler({
      ports: {
        ...ports,
        writes: new OutboundWriteRepository(db.db),
        dispatch: (ctx, w, seq, startAfter) => outbound.dispatch(ctx, w, seq, startAfter),
      } satisfies OutboundPorts,
      operations: adsEditOperations({
        adapter,
        changes,
        drafts,
        inWorkspace: (workspaceId, fn) => tenancy.runWorkspace({ workspaceId }, fn),
        gate: (ctx, id) => new OutboundWriteRepository(db.db).gate(ctx, id),
        now: () => clock,
      }),
      settled: (ctx, writeId) => changes.writeFailed(ctx, writeId),
      logger,
    });
    const payload = { write_id: next.writeId };
    const j = job('outbound.send', next.account, payload);
    const result = await handler.prepare(j);
    return inA((ctx) => handler.commit({ ...j, ctx }, result));
  };
  /** Until no job waits; the time a retry waits for passes. */
  const workAll = async () => {
    const results: unknown[] = [];
    while (jobs.length > 0) {
      results.push(await work());
      clock = new Date(clock.getTime() + HOUR);
    }
    return results;
  };
  const results = async (batchId: string) =>
    (await inA((c) => changes.list(c, { batchId, page: { offset: 0, limit: 100 } }))).items.map(
      (i) => [i.label, i.state, i.problem],
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    ads = new AdsAccountRepository(db.db);
    mock.addHook('onRequest', async (request) => {
      const what = /\/adsApi\/v1\/((?:create|update|query)\/\w+)/.exec(request.url)?.[1];
      if (what === undefined) return;
      if (what.startsWith('query/')) {
        await onLook(what);
        return;
      }
      reached.push(what);
      await onReached(what);
    });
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
      accounts: connections,
      credentials,
      health: connections,
      notifier: new Notifier({ store: new NotificationRepository(db.db), now: () => clock }),
      tokens: new AccessTokenCache(),
      governor: {
        admit: () => Promise.resolve({ ok: true, usageRecorded: false }),
        run: (_input, fn) => fn(),
      },
      now: () => clock,
    };
    outbound = new OutboundQueue({
      queue: {
        send: (_def, input) => {
          jobs.push({
            writeId: (input.payload as { write_id: string }).write_id,
            account: input.channelAccountId ?? '',
          });
          return Promise.resolve({ id: randomUUID(), created: true });
        },
      },
      writes: new OutboundWriteRepository(db.db),
      now: () => clock,
    });
    const options = {
      enqueue: (ctx: TenantContext, write: Parameters<OutboundQueue['enqueue']>[1]) =>
        outbound.enqueue(ctx, write),
      now: () => clock,
    };
    changes = new AdsChangeRepository(db.db, options);
    drafts = new AdsDraftRepository(db.db, { ...options, changes });
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Ads edits test' }),
    );
    await root.query(`SELECT app.workspace_set_module($1, 'advertising', true)`, [A]);
    await root.query(
      `INSERT INTO app.users (id, email, name) VALUES ($1, 'ads@example.test', 'Ad Editor')`,
      [user],
    );
  }, 300_000);

  beforeEach(async () => {
    clock = NOW;
    jobs.length = 0;
    reached.length = 0;
    scenarios.clear();
    onReached = () => Promise.resolve();
    onLook = () => Promise.resolve();
    // The mock's profile is one company's at a time (ADS-2): the last test's is gone.
    await root.query('UPDATE app.ads_profiles SET picked = false, amazon_account_id = NULL');
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[AD-2] a state, a budget, bids, a keyword and negatives reach Amazon, each with its result, and the lists show them at once', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    const k = await keywordOf(s);
    const { batchId, queued } = await send([
      { kind: 'campaign_state', id: c.id, from: word(c.state), to: word('paused'), text: null },
      budget(c, c.budget + 100),
      { kind: 'ad_group_bid', id: g.id, from: money(g.bid), to: money(g.bid + 1), text: null },
      { kind: 'target_bid', id: k.id, from: money(k.bid), to: money(k.bid + 1), text: null },
      { kind: 'target_state', id: k.id, from: word('enabled'), to: word('paused'), text: null },
      keyword(g, 'copper mug', 45),
      { kind: 'negative_add', id: g.id, from: none, to: word('phrase'), text: 'free mug' },
      { kind: 'negative_add', id: c.id, from: none, to: word('exact'), text: 'mug repair' },
    ]);
    expect(queued).toBe(8);
    expect((await results(batchId)).map(([, state]) => state)).toEqual(Array(8).fill('waiting'));
    // One write per kind of row: campaigns, ad groups, targets, and what is added.
    await workAll();
    expect((await results(batchId)).map(([, state]) => state)).toEqual(Array(8).fill('done'));

    const amazon = await atAmazon(s);
    expect(await amazon.campaign({ ids: [ADS_CAMPAIGNS.manual] })).toMatchObject([
      { state: 'paused', budget: { period: 'daily', pence: c.budget + 100 } },
    ]);
    const words = await amazon.targets(g.amazon, false);
    expect(words.find((t) => t.id === k.amazon)).toMatchObject({
      state: 'paused',
      bidPence: k.bid + 1,
    });
    expect(words.filter((t) => t.text === 'copper mug')).toMatchObject([{ bidPence: 45 }]);
    expect(await campaignOf(s, ADS_CAMPAIGNS.manual)).toMatchObject({
      state: 'paused',
      budget: c.budget + 100,
    });
    const { rows } = await root.query(
      `SELECT text, negative, match_type, ad_group_id IS NULL AS whole FROM app.ads_targets
        WHERE profile_id = $1 AND text IN ('copper mug', 'free mug', 'mug repair') ORDER BY text`,
      [s.profile],
    );
    expect(rows).toEqual([
      { text: 'copper mug', negative: false, match_type: 'exact', whole: false },
      { text: 'free mug', negative: true, match_type: 'phrase', whole: false },
      { text: 'mug repair', negative: true, match_type: 'exact', whole: true },
    ]);
  });

  it('[AD-2][AUD-3][SAFE-1] several edits, or more than twice an amount, need a confirmation; each is in the audit log', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const auto = await campaignOf(s, ADS_CAMPAIGNS.auto);
    expect(await refusal(send([budget(c, c.budget * 2 + 1)], false))).toBe('confirmation_required');
    expect(
      await refusal(send([budget(c, c.budget + 1), budget(auto, auto.budget + 1)], false)),
    ).toBe('confirmation_required');
    expect(await inA((x) => changes.preview(x, [budget(c, c.budget * 2 + 1)]))).toMatchObject({
      items: [{ problem: null, moreThanDouble: true }],
      confirm: ['more_than_double'],
      accounts: [{ id: s.account, paused: false }],
    });
    expect(jobs).toEqual([]);
    expect(await refusal(send([budget(c, c.budget * 2)], false))).toBe('sent');
    const { rows } = await root.query<{ user: string; before: unknown; after: unknown }>(
      `SELECT user_id AS user, before, after FROM app.audit_events
        WHERE action = 'ads.changed' AND entity_id = $1`,
      [c.id],
    );
    expect(rows).toEqual([
      {
        user,
        before: { budget_pence: c.budget },
        after: { kind: 'campaign_budget', campaign_id: c.id, budget_pence: c.budget * 2 },
      },
    ]);
  });

  it('[AD-2] one edit that cannot be sent holds back all of them, and the preview says which and why', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const auto = await adGroupOf(s, ADS_CAMPAIGNS.auto);
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    const edits = [
      budget(c, c.budget + 100),
      budget(c, c.budget + 200),
      budget({ id: randomUUID(), budget: 100 }, 200),
      budget({ id: (await campaignOf(s, ADS_CAMPAIGNS.auto)).id, budget: 1 }, 99),
      keyword(auto, 'mug'),
      keyword(g, 'Tall  Mug'),
      keyword(g, 'tall mug'),
    ];
    const check = await inA((x) => changes.preview(x, edits));
    expect(check.items.map((i) => i.problem)).toEqual([
      null,
      'already_there',
      'not_found',
      'out_of_range',
      'not_supported',
      null,
      'already_there',
    ]);
    expect(await refusal(send(edits))).toBe('edit_refused');
    expect(jobs).toEqual([]);
    // What waits or is there already is not sent a second time, however it is typed.
    await send([keyword(g, 'Tall Mug')]);
    expect(await refusal(send([keyword(g, ' tall  MUG ')]))).toBe('edit_refused');
    await workAll();
    expect(await refusal(send([keyword(g, 'TALL MUG')]))).toBe('edit_refused');
  });

  it('[AD-2] a lost answer never makes a second keyword or negative, and a value is read back', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    scenarios.set('amazon_ads', s.key, 'lost_answer', 3);
    const { batchId } = await send([
      keyword(g, 'lost mug'),
      { kind: 'negative_add', id: g.id, from: none, to: word('exact'), text: 'lost negative' },
      budget(c, c.budget + 100),
    ]);
    const outcomes = await workAll();
    expect(outcomes.filter((o) => JSON.stringify(o) === '{"deferred":"retry"}')).toHaveLength(3);
    expect((await results(batchId)).map(([, state]) => state)).toEqual(['done', 'done', 'done']);
    expect(reached.sort()).toEqual(['create/targets', 'create/targets', 'update/campaigns']);
    const amazon = await atAmazon(s);
    const texts = [
      ...(await amazon.targets(g.amazon, false)),
      ...(await amazon.targets(g.amazon, true)),
    ].filter((t) => t.text.startsWith('lost'));
    expect(texts.map((t) => t.text).sort()).toEqual(['lost mug', 'lost negative']);
  });

  it('[AD-2] a part of a batch may fail: the refused one says so, and one Amazon never confirms is not sent again', async () => {
    const s = await shop();
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    scenarios.set('amazon_ads', s.key, 'ads_edit_refused', 1);
    const some = await send([keyword(g, 'refused mug'), keyword(g, 'good mug')]);
    await workAll();
    expect(await results(some.batchId)).toEqual([
      ['refused mug', 'failed', 'refused_by_amazon'],
      ['good mug', 'done', null],
    ]);

    scenarios.set('amazon_ads', s.key, 'ads_edit_silent', 1);
    reached.length = 0;
    const silent = await send([keyword(g, 'silent mug'), keyword(g, 'loud mug')]);
    await workAll();
    expect(await results(silent.batchId)).toEqual([
      ['silent mug', 'failed', 'not_confirmed'],
      ['loud mug', 'done', null],
    ]);
    expect(reached).toEqual(['create/targets']);
  });

  it('[AD-2] a value somebody changed at Amazon since is left alone, and the list shows theirs', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const { batchId } = await send([budget(c, c.budget + 100)]);
    await (await atAmazon(s)).setBudget(ADS_CAMPAIGNS.manual, c.budget + 700);
    await workAll();
    expect((await results(batchId)).map((r) => r.slice(1))).toEqual([
      ['failed', 'changed_at_amazon'],
    ]);
    expect(reached).toEqual([]);
    expect((await campaignOf(s, ADS_CAMPAIGNS.manual)).budget).toBe(c.budget + 700);
  });

  it('[AD-2] a sign-in that may only view: the edit fails and nothing is changed', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    scenarios.set('amazon_ads', s.key, 'ads_view_only');
    const { batchId } = await send([budget(c, c.budget + 100)]);
    await workAll();
    expect((await results(batchId)).map((r) => r.slice(1))).toEqual([['failed', 'read_only']]);
    expect((await campaignOf(s, ADS_CAMPAIGNS.manual)).budget).toBe(c.budget);
  });

  it('[AD-2][SAFE-2] the kill switch stops an edit that waits; when it is off the edit goes once', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const { batchId } = await send([budget(c, c.budget + 100)]);
    await inA((x) => connections.setPaused(x, s.account, true, clock));
    expect(await work()).toEqual({ paused: 'kill_switch' });
    expect(reached).toEqual([]);
    expect((await results(batchId)).map((r) => r.slice(1))).toEqual([['waiting', null]]);
    await inA(async (x) => {
      await connections.setPaused(x, s.account, false, clock);
      await outbound.resumeAccount(x, s.account);
    });
    await workAll();
    expect(reached).toEqual(['update/campaigns']);
    expect((await results(batchId)).map((r) => r.slice(1))).toEqual([['done', null]]);
  });

  it('[AD-2][SAFE-2] a switch turned on while Amazon is looked at stops the edit before it is sent', async () => {
    const s = await shop();
    const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    onLook = async () => {
      await inA((x) => connections.setPaused(x, s.account, true, clock));
    };
    for (const edit of [budget(c, c.budget + 100), keyword(g, 'late mug')]) {
      const { batchId } = await send([edit]);
      expect(await work()).toEqual({ deferred: 'pending' });
      expect(await work()).toEqual({ paused: 'kill_switch' });
      expect(reached).toEqual([]);
      expect((await results(batchId)).map((r) => r.slice(1))).toEqual([['waiting', null]]);
      await inA((x) => connections.setPaused(x, s.account, false, clock));
    }
    onLook = () => Promise.resolve();
    await inA((x) => outbound.resumeAccount(x, s.account));
    await workAll();
    expect(reached.sort()).toEqual(['create/targets', 'update/campaigns']);
  });

  it('[AD-2] a bid that was taken away at Amazon is gone here too, and can be set again', async () => {
    const s = await shop();
    const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
    await send([keyword(g, 'bidless mug')]);
    await workAll();
    const { id } = await one<{ id: string }>(
      `UPDATE app.ads_targets SET bid_pence = 40 WHERE profile_id = $1 AND text = 'bidless mug'
        RETURNING id`,
      [s.profile],
    );
    const bid = (from: number | null): AdsEdit => ({
      kind: 'target_bid',
      id,
      from: { pence: from, word: null },
      to: money(50),
      text: null,
    });
    const stale = await send([bid(40)]);
    await workAll();
    expect((await results(stale.batchId)).map((r) => r[2])).toEqual(['changed_at_amazon']);
    const again = await send([bid(null)]);
    await workAll();
    expect((await results(again.batchId)).map((r) => r[1])).toEqual(['done']);
  });

  // ---- New campaigns ---------------------------------------------------------------------------

  const wizard = async (
    s: Shop,
    over: Partial<AdsNewCampaignInput> = {},
  ): Promise<AdsNewCampaignInput> => ({
    profileId: s.profile,
    name: 'Copper mugs',
    targeting: 'manual',
    dailyBudgetPence: 500,
    startDate: TODAY,
    bidStrategy: 'down_only',
    adGroupName: 'Mugs',
    defaultBidPence: 40,
    listingIds: [await s.listing('MOCK-SKU-1'), await s.listing('MOCK-SKU-2')],
    keywords: [
      { text: 'copper mug', matchType: 'exact', bidPence: 60 },
      { text: 'camping mug', matchType: 'phrase', bidPence: null },
    ],
    negatives: [{ text: 'free', matchType: 'phrase' }],
    switchOn: true,
    ...over,
  });
  const create = async (s: Shop, over?: Partial<AdsNewCampaignInput>) => {
    const input = await wizard(s, over);
    return inA((c) => drafts.create(c, by, input));
  };
  const draftNow = (id: string) => inA((c) => drafts.get(c, id));

  it('[AD-2] a new campaign is made paused, part by part, and switched on when all of it is there', async () => {
    const s = await shop();
    const made = await create(s);
    expect(made).toMatchObject({ state: 'making', step: 'campaign', switchedOn: false });
    expect(made.name).toMatch(/^Copper mugs \(OB-[0-9a-f]{8}\)$/);
    const states: string[] = [];
    onReached = async (what) => {
      if (what === 'create/campaigns') return;
      const [c] = await (await atAmazon(s)).campaign({ name: made.name });
      states.push(`${what} ${c?.state ?? 'none'}`);
    };
    await workAll();
    // Nothing of it can spend before the last step.
    expect(states).toEqual([
      'create/adGroups paused',
      'create/ads paused',
      'create/targets paused',
      'create/targets paused',
      'update/campaigns paused',
    ]);
    expect(await draftNow(made.id)).toMatchObject({ state: 'done', switchedOn: true });
    const amazon = await atAmazon(s);
    const [c] = await amazon.campaign({ name: made.name });
    expect(c).toMatchObject({
      state: 'enabled',
      targeting: 'manual',
      budget: { period: 'daily', pence: 500 },
    });
    const g = await adGroupOf(s, c?.id ?? '');
    expect((await amazon.products(g.amazon)).map((p) => p.sku).sort()).toEqual([
      'MOCK-SKU-1',
      'MOCK-SKU-2',
    ]);
    expect((await amazon.targets(g.amazon, false)).map((t) => [t.text, t.bidPence])).toEqual([
      ['copper mug', 60],
      ['camping mug', null],
    ]);
    expect((await amazon.targets(g.amazon, true)).map((t) => t.text)).toEqual(['free']);
    // The lists have it at once, and today's read of the structure keeps it one campaign.
    expect(await campaignOf(s, c?.id ?? '')).toMatchObject({ state: 'enabled', budget: 500 });
    await adsStructureHandler({
      ports,
      adapter,
      logger,
      ads,
      warehouse: new AdsWarehouse(db.db),
    }).prepare(job('ads.structure', s.account, { profile_id: s.profile }));
    expect(await campaignOf(s, c?.id ?? '')).toMatchObject({ state: 'enabled', budget: 500 });
    const { n } = await one<{ n: number }>(
      'SELECT count(*)::int AS n FROM app.ads_campaigns WHERE profile_id = $1 AND name = $2',
      [s.profile, made.name],
    );
    expect(n).toBe(1);
  });

  it('[AD-2] an automatic campaign that is not to be switched on stays paused', async () => {
    const s = await shop();
    const made = await create(s, {
      targeting: 'auto',
      keywords: [],
      negatives: [],
      switchOn: false,
    });
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'done', switchedOn: false });
    expect(await (await atAmazon(s)).campaign({ name: made.name })).toMatchObject([
      { state: 'paused', targeting: 'auto' },
    ]);
  });

  it('[AD-2] whichever answer is lost, there is never a second campaign, ad group, product or keyword', async () => {
    const s = await shop();
    const made = await create(s);
    // Every write's answer is lost once: the next attempt finds the part and goes on.
    scenarios.set('amazon_ads', s.key, 'lost_answer', 6);
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'stopped', problem: 'not_confirmed' });
    scenarios.clear();
    await inA((c) => drafts.resume(c, by, made.id));
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'done', switchedOn: true });
    expect(reached.filter((r) => r.startsWith('create/'))).toEqual([
      'create/campaigns',
      'create/adGroups',
      'create/ads',
      'create/targets',
      'create/targets',
    ]);
    const amazon = await atAmazon(s);
    expect(await amazon.campaign({ name: made.name })).toHaveLength(1);
  });

  it('[AD-2] a new campaign that stops half way spends nothing, says where, and goes on when asked', async () => {
    const s = await shop();
    const bad = await create(s, { listingIds: [await s.listing('MOCK-BAD-1')] });
    await workAll();
    expect(await draftNow(bad.id)).toMatchObject({
      state: 'stopped',
      step: 'products',
      problem: 'refused_by_amazon',
      switchedOn: false,
    });
    expect(await (await atAmazon(s)).campaign({ name: bad.name })).toMatchObject([
      { state: 'paused' },
    ]);

    // One refusal at the ad group: the campaign that is there is used again.
    const made = await create(s);
    // T-1904: both are not finished. A list from the database, as after a restart.
    const unfinished = async (page = { offset: 0, limit: 10 }) => {
      const again = new AdsDraftRepository(db.db, { changes });
      const list = await inA((c) => again.list(c, { profileId: s.profile, page }));
      return [list.items.map((d) => [d.id, d.state, d.step, d.problem]), list.total];
    };
    const stopped = [bad.id, 'stopped', 'products', 'refused_by_amazon'];
    expect(await unfinished()).toEqual([[[made.id, 'making', 'campaign', null], stopped], 2]);
    expect(await unfinished({ offset: 1, limit: 10 })).toEqual([[stopped], 2]);
    onReached = (what) => {
      if (what === 'create/adGroups') scenarios.set('amazon_ads', s.key, 'ads_edit_refused', 1);
      return Promise.resolve();
    };
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'stopped', step: 'ad_group' });
    expect(await refusal(inA((c) => drafts.resume(c, by, randomUUID())))).toBe('not_found');
    onReached = () => Promise.resolve();
    reached.length = 0;
    expect(await inA((c) => drafts.resume(c, by, made.id))).toMatchObject({ state: 'making' });
    expect(await refusal(inA((c) => drafts.resume(c, by, made.id)))).toBe('not_stopped');
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'done', switchedOn: true });
    expect(reached).not.toContain('create/campaigns');
    expect(await unfinished()).toEqual([[stopped], 1]);
  });

  it('[AD-2][SAFE-2] the kill switch between two parts holds the rest, and the campaign stays paused', async () => {
    const s = await shop();
    const made = await create(s);
    onReached = async (what) => {
      if (what === 'create/adGroups') {
        await inA((c) => connections.setPaused(c, s.account, true, clock));
      }
    };
    expect(await work()).toEqual({ deferred: 'pending' });
    expect(reached).toEqual(['create/campaigns', 'create/adGroups']);
    expect(await work()).toEqual({ paused: 'kill_switch' });
    expect(await draftNow(made.id)).toMatchObject({ state: 'making', step: 'products' });
    expect(await (await atAmazon(s)).campaign({ name: made.name })).toMatchObject([
      { state: 'paused' },
    ]);
    onReached = () => Promise.resolve();
    await inA(async (c) => {
      await connections.setPaused(c, s.account, false, clock);
      await outbound.resumeAccount(c, s.account);
    });
    await workAll();
    expect(await draftNow(made.id)).toMatchObject({ state: 'done', switchedOn: true });
    expect(reached.filter((r) => r === 'create/campaigns')).toHaveLength(1);
  });

  it('[AD-2] only live listings of the profile’s own seller account can be advertised', async () => {
    const s = await shop();
    const mine = await s.listing('MOCK-MINE');
    const ended = await s.listing('MOCK-ENDED');
    await root.query('UPDATE app.listings SET ended_at = now() WHERE id = $1', [ended]);
    const list = await inA((c) =>
      drafts.listings(c, { profileId: s.profile, q: 'mock-m', page: { offset: 0, limit: 10 } }),
    );
    expect(list).toMatchObject({ total: 1, items: [{ id: mine, sellerSku: 'MOCK-MINE' }] });
    expect(await refusal(create(s, { listingIds: [mine, ended] }))).toBe('edit_refused');
    expect(await refusal(create(s, { profileId: randomUUID() }))).toBe('not_found');
    expect(jobs).toEqual([]);
  });

  it('[AD-5] deleting a profile’s data deletes its edits and new campaigns too, also one that waits', async () => {
    const s = await shop();
    const made = await create(s);
    await workAll();
    await send([budget(await campaignOf(s, ADS_CAMPAIGNS.manual), 777)]);
    const tables = ['ads_changes', 'ads_campaign_drafts', 'ads_draft_parts', 'ads_campaigns'];
    const left = async () => {
      const counts: number[] = [];
      for (const table of tables) {
        const { n } = await one<{ n: number }>(
          `SELECT count(*)::int AS n FROM app.${table} WHERE profile_id = $1`,
          [s.profile],
        );
        counts.push(n);
      }
      return counts;
    };
    expect((await left()).every((n) => n > 0)).toBe(true);
    await inA((c) =>
      ads.setProfiles(
        c,
        { actor: { kind: 'system' } },
        { channelAccountId: s.account, profiles: [], deleteRemoved: true },
        clock,
      ),
    );
    expect(await left()).toEqual([0, 0, 0, 0]);
    // Its job finds nothing to do, and nothing reaches Amazon.
    reached.length = 0;
    expect(await work()).toEqual({ sent: true });
    expect(reached).toEqual([]);
    expect(await refusal(draftNow(made.id))).toBe('not_found');
  });

  describe('the advertising rules (AD-3, NTF-1, ADR-116 15)', () => {
    const now = () => clock;
    const engine = () => new AdsRuleEngine(db.db, { changes, now });
    const rules = () => new AdsRuleRepository(db.db, { changes, now });
    const notifier = () => ports.notifier;
    const every = { offset: 0, limit: 50 };

    /** Yesterday's figures: the keyword cost £10 and sold for £20. */
    const figures = async (s: Shop, keywordId: string) => {
      const day = addDays(londonDate(clock), -1);
      await root.query('DELETE FROM app.ads_coverage WHERE profile_id = $1', [s.profile]);
      await root.query(
        `INSERT INTO app.ads_coverage (workspace_id, company_id, profile_id, dataset, from_day,
           to_day, read_at)
         SELECT workspace_id, company_id, id, 'targets', $2::date - 30, $2::date, $3
           FROM app.ads_profiles WHERE id = $1`,
        [s.profile, day, clock],
      );
      await root.query('UPDATE app.ads_profiles SET structure_read_at = $2 WHERE id = $1', [
        s.profile,
        clock,
      ]);
      await root.query(
        `INSERT INTO app.ads_target_days (workspace_id, company_id, profile_id, campaign_id,
           ad_group_id, target_id, day, impressions, clicks, spend_pence, orders, units, sales_pence)
         SELECT workspace_id, company_id, profile_id, campaign_id, ad_group_id, id, $2::date, 900,
                40, 1000, 2, 2, 2000 FROM app.ads_targets WHERE id = $1`,
        [keywordId, day],
      );
    };
    const RULE: AdsRuleInput = {
      name: 'Dear keywords',
      appliesTo: 'targets',
      campaignIds: null,
      conditions: [{ metric: 'acos', is: 'above', value: 4_000 }],
      lookbackDays: 7,
      action: { kind: 'bid_up', percentBp: 1_000 },
      schedule: { kind: 'daily', time: '13:00' },
      maxChangeBp: 5_000,
      minBidPence: 2,
      maxBidPence: 1_000,
    };
    /** A rule that is on, tried first as its admin does, and the time of its next run. */
    const live = async (s: Shop, input = RULE) => {
      const made = await inA((c) => rules().create(c, by, s.profile, input));
      const { run } = await inA((c) => rules().dryRun(c, made.id, 1));
      const handler = adsRuleDryHandler({ rules: engine() });
      const j = job('ads.rule_dry', s.account, { run_id: run.id });
      await inA((ctx) => handler.commit({ ...j, ctx }, undefined));
      const { nextRunAt } = await inA((c) =>
        rules().switch(c, by, made.id, { on: true, expectedVersion: 1 }),
      );
      if (nextRunAt === null) throw new Error('not on');
      return { id: made.id, nextRunAt };
    };
    const runRule = (s: Shop, ruleId: string) => {
      const handler = adsRuleRunHandler({ rules: engine(), notifier: notifier() });
      const j = job('ads.rule_run', s.account, { rule_id: ruleId });
      return inA((ctx) => handler.commit({ ...j, ctx }, undefined));
    };
    const care = () =>
      inA((ctx) =>
        adsRuleCareHandler({ rules: engine(), notifier: notifier() })({
          ...job('ads.rule_care', '', {}),
          ctx,
        }),
      );
    const newest = async (ruleId: string) => {
      const { items } = await inA((c) => rules().runs(c, { ruleId, dry: false, page: every }));
      return inA((c) => rules().run(c, items[0]?.id ?? '', every));
    };
    /** The open notices of the account's rules. */
    const told = async (s: Shop) => {
      const { rows } = await root.query<{ type: string }>(
        `SELECT type FROM app.notifications
          WHERE channel_account_id = $1 AND type LIKE 'ads.rule%' AND resolved_at IS NULL
          ORDER BY type`,
        [s.account],
      );
      return rows.map((r) => r.type);
    };

    it('[AD-3][SAFE-1] a run changes the bid at Amazon once, also when its job starts twice, and tells the admins', async () => {
      const s = await shop();
      const k = await keywordOf(s);
      await figures(s, k.id);
      const rule = await live(s);
      expect(jobs).toEqual([]);

      const sent: [string, string][] = [];
      const sweep = () =>
        sweepAdsRules({
          directory: { listIds: () => Promise.resolve([A]) },
          tenancy,
          rules: engine(),
          queue: {
            send: (def, input) => {
              sent.push([def.type, JSON.stringify(input.payload)]);
              return Promise.resolve({ id: randomUUID(), created: true });
            },
          },
          now: clock,
        });
      const care = ['ads.rule_care', '{}'];
      expect(await sweep()).toBe(0);
      clock = rule.nextRunAt;
      expect(await sweep()).toBe(1);
      expect(sent).toEqual([care, care, ['ads.rule_run', JSON.stringify({ rule_id: rule.id })]]);

      expect(await runRule(s, rule.id)).toMatchObject({ changes: 1, stopped: null });
      expect(await runRule(s, rule.id)).toEqual({ skipped: 'not_due' });
      expect(await workAll()).toHaveLength(1);
      expect(reached).toEqual(['update/targets']);
      const { bid } = await keywordOf(s);
      expect(bid).toBeGreaterThan(k.bid);
      expect((bid - k.bid) * 10).toBeLessThanOrEqual(k.bid);
      const g = await adGroupOf(s, ADS_CAMPAIGNS.manual);
      const words = await (await atAmazon(s)).targets(g.amazon, false);
      expect(words.find((t) => t.id === k.amazon)?.bidPence).toBe(bid);
      expect((await newest(rule.id)).items).toMatchObject([
        {
          old: k.bid,
          new: bid,
          state: 'done',
          problem: null,
          metrics: { spend: 1_000n, sales: 2_000n },
        },
      ]);
      expect(await told(s)).toEqual(['ads.rule_changes']);
    });

    it('[AD-3][SAFE-2] with the account paused nothing is changed and the admins are told, until a run is well again', async () => {
      const s = await shop();
      const k = await keywordOf(s);
      await figures(s, k.id);
      const rule = await live(s);
      await inA((c) => connections.setPaused(c, s.account, true, clock));
      clock = rule.nextRunAt;
      expect(await runRule(s, rule.id)).toMatchObject({ changes: 0, stopped: 'paused' });
      expect(jobs).toEqual([]);
      expect(await told(s)).toEqual(['ads.rule_stopped']);
      await inA((c) => connections.setPaused(c, s.account, false, clock));
      clock = new Date(clock.getTime() + 24 * HOUR);
      await figures(s, k.id);
      expect(await runRule(s, rule.id)).toMatchObject({ changes: 1 });
      expect(await told(s)).toEqual(['ads.rule_changes']);
    });

    it('[AD-3] a bid that somebody changed at Amazon since the last read is left alone, that day and the next', async () => {
      const s = await shop();
      const k = await keywordOf(s);
      await figures(s, k.id);
      const rule = await live(s);
      const a = await adapter();
      const token = await a.authenticate(new Secret(s.key));
      await a.updateTargets(token, ADS_UK_PROFILE, [{ id: k.amazon, bidPence: k.bid + 7 }]);
      reached.length = 0;
      clock = rule.nextRunAt;
      await runRule(s, rule.id);
      await workAll();
      expect(reached).toEqual([]);
      expect((await newest(rule.id)).items).toMatchObject([
        { state: 'failed', problem: 'changed_at_amazon' },
      ]);
      expect((await keywordOf(s)).bid).toBe(k.bid + 7);
      clock = new Date(rule.nextRunAt.getTime() + 24 * HOUR);
      await figures(s, k.id);
      expect(await runRule(s, rule.id)).toMatchObject({ changes: 0 });
      expect((await newest(rule.id)).items).toMatchObject([{ skipped: 'changed_by_somebody' }]);
      // Amazon refused nothing, so there is nothing to tell.
      expect(await care()).toEqual({ refused: 0 });
    });

    it('[AD-3][NTF-1] an edit that Amazon refuses is told once, and a run that cannot be made says so', async () => {
      const s = await shop();
      const k = await keywordOf(s);
      await figures(s, k.id);
      const rule = await live(s);
      clock = rule.nextRunAt;
      await runRule(s, rule.id);
      await root.query(
        `UPDATE app.ads_changes SET problem = 'refused_by_amazon' WHERE rule_id = $1`,
        [rule.id],
      );
      expect(await care()).toEqual({ refused: 1 });
      expect(await care()).toEqual({ refused: 0 });
      expect(await told(s)).toEqual(['ads.rule_changes', 'ads.rule_stopped']);

      clock = new Date(clock.getTime() + 24 * HOUR);
      const handler = adsRuleRunHandler({ rules: engine(), notifier: notifier() });
      const j = job('ads.rule_run', s.account, { rule_id: rule.id });
      await inA((ctx) => handler.failed?.({ ...j, ctx }, new Error('x')) ?? Promise.resolve());
      expect((await newest(rule.id)).run).toMatchObject({ state: 'stopped', stopped: 'failed' });
      expect(await told(s)).toEqual(['ads.rule_changes', 'ads.rule_stopped', 'ads.rule_stopped']);
    });

    // F-M19-T1903-01: the first request was lost, and Amazon did not do it.
    const LOST: readonly [string, AdsRuleInput, (id: string) => Promise<unknown>, boolean][] = [
      ['nothing happened', RULE, () => Promise.resolve(), true],
      [
        'the rule was switched off',
        RULE,
        (id) => inA((c) => rules().switch(c, by, id, { on: false, expectedVersion: 1 })),
        false,
      ],
      ['the rule was changed', RULE, (id) => inA((c) => rules().update(c, by, id, RULE, 1)), false],
      ['the rule was deleted', RULE, (id) => inA((c) => rules().remove(c, by, id)), false],
      [
        'the module was switched off',
        RULE,
        () => root.query(`SELECT app.workspace_set_module($1, 'advertising', false)`, [A]),
        false,
      ],
      [
        '48 hours passed',
        RULE,
        () => Promise.resolve((clock = new Date(clock.getTime() + 48 * HOUR))),
        false,
      ],
      [
        'its weekday is over',
        {
          ...RULE,
          appliesTo: 'campaigns',
          conditions: [],
          action: { kind: 'set_budget', amountPence: 1_234 },
          schedule: { kind: 'budget_days', days: [1, 2, 3, 4, 5, 6, 7] },
        },
        () => Promise.resolve((clock = new Date(clock.getTime() + 24 * HOUR))),
        false,
      ],
    ];
    it.each(LOST)(
      '[AD-3][SAFE-2] an edit whose answer was lost, then %s: sent again only while the rule wants it',
      async (_, input, then, again) => {
        const s = await shop();
        const k = await keywordOf(s);
        await figures(s, k.id);
        const rule = await live(s, input);
        clock = rule.nextRunAt;
        expect((await runRule(s, rule.id)) as object).toMatchObject({ stopped: null });
        const sent = await root.query<{ id: string }>(
          'SELECT id FROM app.ads_changes WHERE rule_id = $1',
          [rule.id],
        );
        const ids = sent.rows.map((r) => r.id);
        expect(ids.length).toBeGreaterThan(0);
        expect(await inA((c) => changes.markSent(c, ids, clock))).toBe(true);
        try {
          await then(rule.id);
          await workAll();
          expect(reached).toEqual(again ? ['update/targets'] : []);
          const { rows } = await root.query<{ problem: string | null; done: boolean }>(
            'SELECT problem, done_at IS NOT NULL AS done FROM app.ads_changes WHERE id = ANY ($1)',
            [ids],
          );
          const want = again
            ? { problem: null, done: true }
            : { problem: 'not_confirmed', done: false };
          expect(rows).toEqual(ids.map(() => want));
        } finally {
          await root.query(`SELECT app.workspace_set_module($1, 'advertising', true)`, [A]);
        }
      },
    );

    describe('a workspace that is not active (PLAT-2, DEL-1, AD-5)', () => {
      const become = (status: 'active' | 'suspended' | 'archived') =>
        root.query('UPDATE app.workspaces SET status = $2 WHERE id = $1', [A, status]);
      const sweep = () =>
        sweepAdsRules({
          directory: { listIds: () => Promise.resolve([A]) },
          tenancy,
          rules: engine(),
          queue: { send: () => Promise.resolve({ id: randomUUID(), created: true }) },
          now: clock,
        });
      const sent: { type: string; account: string | undefined; payload: unknown }[] = [];
      const keys: string[] = [];
      const queue: Pick<JobQueue, 'send'> = {
        send: (def, input) => {
          keys.push(input.idempotencyKey);
          sent.push({ type: def.type, account: input.channelAccountId, payload: input.payload });
          return Promise.resolve({ id: randomUUID(), created: true });
        },
      };
      const endAccounts = () =>
        inA((ctx) =>
          workspaceEndAccountsHandler({
            workspaces: new WorkspaceRepository(db.db),
            rules: engine(),
            accounts: new ChannelAccountRepository(db.db),
            credentials,
            listings: new CatalogueRepository(db.db),
            stock: { onListingsEnded: () => Promise.resolve() },
            amazon: new AmazonAccountRepository(db.db, { environment: 'mock' }),
            ads,
            audit: new AuditLog(db.db),
            queue,
            logger,
            now,
          })({ ...job('workspace.end_accounts', '', {}), ctx }),
        );
      const count = async (from: string) =>
        (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`, [A])).n;

      it('[PLAT-2][AD-3] a rule of an archived workspace does not run, and nothing reaches Amazon', async () => {
        const s = await shop();
        const k = await keywordOf(s);
        await figures(s, k.id);
        const rule = await live(s);
        clock = rule.nextRunAt;
        await become('archived');
        try {
          expect(await sweep()).toBe(0);
          expect(await runRule(s, rule.id)).toEqual({ skipped: 'not_due' });
          expect(jobs).toEqual([]);
        } finally {
          await become('active');
        }
      });

      it('[PLAT-2][SAFE-2] an edit that waits, or that is looked up when the workspace is archived, is cancelled', async () => {
        const s = await shop();
        const c = await campaignOf(s, ADS_CAMPAIGNS.manual);
        await send([budget(c, c.budget + 100)]);
        await become('archived');
        try {
          expect(await work()).toEqual({ skipped: 'workspace_closed' });
          await become('active');
          await send([budget(c, c.budget + 200)]);
          onLook = async () => {
            await become('archived');
          };
          await workAll();
          expect(reached).toEqual([]);
          // Both writes of this shop: the one that waited, and the one that was looked up.
          const { rows } = await root.query<{ state: string }>(
            `SELECT state FROM app.outbound_writes
              WHERE channel_account_id = (SELECT channel_account_id FROM app.ads_profiles
                                           WHERE workspace_id = $1 AND id = $2)`,
            [A, s.profile],
          );
          expect(rows).toEqual([{ state: 'cancelled' }, { state: 'cancelled' }]);
        } finally {
          onLook = () => Promise.resolve();
          await become('active');
        }
      });

      it('[PLAT-2][AD-3] a workspace made active again after a suspension works as before', async () => {
        const s = await shop();
        const k = await keywordOf(s);
        await figures(s, k.id);
        const rule = await live(s);
        await become('suspended');
        await become('active');
        clock = rule.nextRunAt;
        expect(await runRule(s, rule.id)).toMatchObject({ changes: 1 });
        await workAll();
        expect(reached).toEqual(['update/targets']);
        await inA((c) => rules().switch(c, by, rule.id, { on: false, expectedVersion: 1 }));
      });

      // Last: it ends the workspace of this file.
      it('[PLAT-2][DEL-1][AD-5][EBAY-11] closing stops every rule, deletes every sign-in at once and the marketplace data on day 10', async () => {
        const s = await shop();
        const k = await keywordOf(s);
        await figures(s, k.id);
        const rule = await live(s);
        const ebay = randomUUID();
        await root.query(
          `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
           SELECT $1, workspace_id, company_id, 'ebay', 'eBay UK' FROM app.channel_accounts
            WHERE id = $2`,
          [ebay, s.account],
        );
        await inA((c) => credentials.replace(c, ebay, 'ebay', new Secret(`${TOKEN_MARKER}ebay`)));
        await root.query(
          `INSERT INTO app.sync_cursors (workspace_id, channel_account_id, stream, updated_at)
           VALUES ($1, $2, 'ebay.orders', $3)`,
          [A, ebay, clock],
        );
        const signIns = 'app.credentials WHERE workspace_id = $1';
        const held = await count(signIns);
        expect(held).toBeGreaterThan(1);

        // A workspace in use, or suspended, is refused and loses nothing.
        for (const status of ['active', 'suspended'] as const) {
          await become(status);
          await expect(endAccounts()).rejects.toThrow(/archived/);
        }
        expect(await count(signIns)).toBe(held);

        await become('archived');
        // Until its accounts have ended, the hourly watch reads none of them.
        const watched = () => inA((c) => ads.watched(c));
        expect(await watched()).toEqual([]);
        expect(await endAccounts()).toMatchObject({ sign_ins: held, purges: 0 });
        expect(await count(signIns)).toBe(0);
        expect(
          await count('app.channel_accounts WHERE workspace_id = $1 AND archived_at IS NULL'),
        ).toBe(0);
        expect(await count('app.ads_rules WHERE workspace_id = $1 AND is_on')).toBe(0);
        expect(
          (await watched()).find((a) => a.channelAccountId === s.account)?.deletion,
        ).toMatchObject({ cause: 'disconnected', startedAt: clock });
        const { rows } = await root.query(
          `SELECT action, actor_kind FROM app.audit_events
            WHERE workspace_id = $1 AND entity_id = ANY ($2) AND actor_kind = 'system'
              AND action IN ('advertising.rule_switched', 'connection.removed') ORDER BY action`,
          [A, [rule.id, s.account]],
        );
        expect(rows).toEqual([
          { action: 'advertising.rule_switched', actor_kind: 'system' },
          { action: 'connection.removed', actor_kind: 'system' },
        ]);
        expect(sent).toEqual([]);
        // Every later day finds nothing to end.
        const nothing = { rules: 0, accounts: 0, sign_ins: 0, purges: 0 };
        expect(await endAccounts()).toEqual(nothing);

        // Day 10: the Ads data by its own clock, eBay's by this job.
        await root.query(
          `UPDATE app.channel_accounts SET archived_at = $2 WHERE workspace_id = $1`,
          [A, clock],
        );
        clock = new Date(clock.getTime() + 10 * 24 * HOUR);
        await inA((ctx) =>
          adsWatchHandler({
            ads,
            accounts: new ChannelAccountRepository(db.db),
            audit: new AuditLog(db.db),
            notifier: notifier(),
            queue,
            logger,
            now,
          })({ ...job('ads.watch', '', {}), ctx }),
        );
        expect(await count('app.ads_rules WHERE workspace_id = $1')).toBe(0);
        expect(await count('app.ads_campaigns WHERE workspace_id = $1')).toBe(0);
        sent.length = 0;
        expect(await endAccounts()).toMatchObject({ purges: 1 });
        expect(sent).toEqual([{ type: 'ebay.account_purge', account: ebay, payload: {} }]);
        // A purge that failed for good is sent again the next day: the queue drops a repeated key.
        const [first] = keys.splice(0).slice(-1);
        clock = new Date(clock.getTime() + 24 * HOUR);
        expect(await endAccounts()).toMatchObject({ purges: 1 });
        expect(keys).toHaveLength(1);
        expect(keys).not.toContain(first);
        sent.length = 0;
        const purge = { ...job('ebay.account_purge', ebay, {}) };
        await inA((ctx) =>
          ebayAccountPurgeHandler({
            accounts: new ChannelAccountRepository(db.db),
            queue,
            now,
          })({ ...purge, ctx }),
        );
        expect(await count(`app.sync_cursors WHERE workspace_id = $1`)).toBe(0);
        expect(sent).toEqual([
          {
            type: 'pii.delete',
            account: ebay,
            payload: {
              trigger: 'workspace_closure',
              scope: { type: 'channel_account', channel_account_id: ebay },
            },
          },
        ]);
        expect(await endAccounts()).toEqual(nothing);
      });
    });
  });
});
