import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  DeletionLog,
  EbayFeedbackRepository,
  ebayFeedbackReplyWrite,
  EbayInboxRepository,
  EbayStandardsRepository,
  ErasureRequestRepository,
  migrateMain,
  NotificationRepository,
  OutboundWriteRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  ProviderHttp,
  type OutboundPorts,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import type { PreparingJob } from '@omnibridge/queue';
import {
  scanDatabaseForMarkers,
  startRoleCluster,
  TOKEN_MARKER,
  type RoleCluster,
} from '@omnibridge/testkit';
import { VaultClient } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestVault, type TestVault } from '../../pii-vault/src/testing.ts';
import { piiDeleteHandler, piiExpiryHandler } from './deletion.ts';
import { ebaySettled } from './ebay-messages.ts';
import {
  ebayFeedbackHandler,
  ebayFeedbackOperations,
  ebayStandardsHandler,
} from './ebay-service.ts';
import { outboundSendHandler } from './outbound.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const EBAY = 'ebay';
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => (lines.push(line), true) },
});

/** T-1502 in the worker, against the eBay mock and a real vault: feedback and seller standards. */
describe('eBay feedback and seller standards in the worker (CS-3, HLT-2, HLT-4, DP-5)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let vaultServer: TestVault;
  let vault: VaultClient;
  let webVault: VaultClient;
  let deletion: VaultClient;
  let feedback: EbayFeedbackRepository;
  let standards: EbayStandardsRepository;
  let http: ProviderHttp;
  let mockUrl = '';
  let ports: Omit<SyncPorts, 'cursors' | 'governor'> & Pick<OutboundPorts, 'governor'>;
  let credentials: AccountCredentials;
  let company = '';
  let clock = new Date();
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const W = randomUUID();
  const user = randomUUID();
  const calls: string[] = [];
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W }, fn);
  const adapter = () =>
    Promise.resolve(
      createEbayAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
        pageSize: 2,
      }),
    );
  const jobOf = <P>(type: string, payload: P, accountId?: string): PreparingJob<P> => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: W,
      ...(accountId === undefined ? {} : { channel_account_id: accountId }),
      idempotency_key: randomUUID(),
      attempt: 1,
      type,
      payload,
    },
    payload,
    attempt: 1,
    progress: () => Promise.resolve(),
  });
  const readFeedback = (id: string, use: VaultClient = vault) =>
    ebayFeedbackHandler({ ports, adapter, feedback, vault: use, notifier: ports.notifier, logger })
      .prepare(jobOf('ebay.feedback', {}, id))
      .catch((err: unknown) => err);
  const readStandards = (id: string) =>
    ebayStandardsHandler({ ports, adapter, standards, notifier: ports.notifier, logger })
      .prepare(jobOf('ebay.standards', {}, id))
      .catch((err: unknown) => err);

  const post = async (path: string, body: object) => {
    const res = await fetch(`${mockUrl}/_mock/ebay/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { id: string };
  };
  const onEbay = async (account: string) => {
    const res = await fetch(
      `${mockUrl}/_mock/ebay/feedback?account=${encodeURIComponent(account)}`,
    );
    return ((await res.json()) as { feedback: { id: string; type: string; response?: string }[] })
      .feedback;
  };
  const connect = async () => {
    const id = await inW((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'ebay',
        displayName: 'eBay UK',
      }),
    );
    const refresh = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    await inW((c) => credentials.replace(c, id, 'ebay', refresh));
    return { id, seller: refresh.reveal() };
  };
  const list = async (id: string) =>
    (
      await inW((c) =>
        feedback.list(
          c,
          { channelAccountId: id },
          new Date(clock.getTime() - 365 * DAY_MS),
          { offset: 0, limit: 50 },
          10_001,
        ),
      )
    ).items;
  const negative = async (id: string) => {
    const found = (await list(id)).find((f) => f.rating === 'negative');
    if (found === undefined) throw new Error('no negative feedback');
    return found;
  };
  const card = async (id: string) =>
    (await inW((c) => standards.cards(c, {}))).find((c) => c.channelAccountId === id);
  const notices = async (accountId: string) =>
    (
      await root.query<{ type: string; kind: string; id: string; open: boolean; params: object }>(
        `SELECT type, record_kind AS kind, record_id AS id, resolved_at IS NULL AS open, params
           FROM app.notifications WHERE channel_account_id = $1 ORDER BY created_at, id`,
        [accountId],
      )
    ).rows;

  /** One deletion run through the vault and db-main, as the worker's job does it. */
  const forget = async (trigger: 'ebay_account_deletion' | 'erasure', refs: string[]) => {
    const handler = piiDeleteHandler({
      vault: deletion,
      log: new DeletionLog(db.db),
      erasures: new ErasureRequestRepository(db.db),
      logger,
      now: () => clock,
    });
    const job = jobOf('pii.delete', {
      trigger,
      scope: { type: 'refs' as const, pii_refs: refs },
    });
    const result = await handler.prepare(job);
    await inW((ctx) => handler.commit({ ...job, ctx }, result));
  };

  /** A reply as the web app makes one, and its write. */
  /** The hourly expiry run. */
  const expire = async () => {
    const handler = piiExpiryHandler({
      vault: deletion,
      log: new DeletionLog(db.db),
      erasures: new ErasureRequestRepository(db.db),
      logger,
      now: () => clock,
    });
    const job = jobOf('pii.expiry', {});
    const result = await handler.prepare(job);
    await inW((ctx) => handler.commit({ ...job, ctx }, result));
  };
  const reply = async (id: string, text: string) => {
    const f = await negative(id);
    const write = await inW(async (c) => {
      const row = await feedback.startReply(c, f.id, { text, userId: user, at: clock });
      if (row === undefined || row === 'taken') throw new Error(`no reply: ${String(row)}`);
      const w = await new OutboundWriteRepository(db.db).insert(
        c,
        ebayFeedbackReplyWrite(row, clock),
        clock,
      );
      await feedback.setReplyWrite(c, row.id, w.id);
      return w.id;
    });
    return { write, feedback: f };
  };
  const sendWrite = async (writeId: string) => {
    const handler = outboundSendHandler({
      ports: {
        ...ports,
        writes: new OutboundWriteRepository(db.db),
        dispatch: () => Promise.resolve(),
      },
      operations: ebayFeedbackOperations({ adapter, feedback, tenancy }),
      settled: ebaySettled({
        inbox: new EbayInboxRepository(db.db),
        feedback,
        queue: { send: () => Promise.reject(new Error('no conversation here')) },
      }),
      logger,
    });
    const job = jobOf('outbound.send', { write_id: writeId });
    const result = await handler.prepare(job);
    return inW((ctx) => handler.commit({ ...job, ctx }, result));
  };

  beforeAll(async () => {
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    root = new pg.Pool({ connectionString: main.container.getConnectionUri(), max: 1 });
    vaultServer = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
      now: () => clock,
    });
    const client = (token: string) => new VaultClient({ baseUrl: vaultServer.baseUrl, token });
    vault = client(vaultServer.tokens.worker);
    webVault = client(vaultServer.tokens.web);
    deletion = client(vaultServer.tokens.deletion);
    db = createMainDb({ ...main.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    feedback = new EbayFeedbackRepository(db.db);
    standards = new EbayStandardsRepository(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: mockUrl });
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
      accounts: connections,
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
    await tenancy.run({ workspaceId: W, companyIds: [], userId: user }, async (c) => {
      await new WorkspaceRepository(db.db).create(c, { name: 'eBay service test' });
      await new UserRepository(db.db).create(c, {
        id: user,
        email: `${user}@example.test`,
        name: 'Sam Packer',
      });
    });
    company = await inW((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Svc Ltd',
        tradingName: 'Svc',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  }, 300_000);

  beforeEach(() => {
    clock = new Date();
    calls.length = 0;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await vaultServer.close();
    await db.destroy();
    await root.end();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[CS-3][DP-5][DP-8] the first read keeps 12 months and eBay’s counts; names go to the vault for 30 days only', async () => {
    const { id } = await connect();
    expect(await readFeedback(id)).toEqual({ read: 4, added: 4 });
    const items = await list(id);
    expect(items.map((f) => [f.rating, f.comment, f.itemTitle, f.reply])).toEqual([
      ['positive', 'Arrived next day', 'Mock mug', null],
      ['negative', 'Broken. Ring me on [removed]', 'Mock mug', null],
      ['neutral', 'It was late', 'Mock mug', null],
      ['positive', null, null, null],
    ]);
    // Only the two of the last 30 days have a name to show.
    const refs = items.map((f) => f.buyerRef);
    expect(refs.map((r) => r !== null)).toEqual([true, true, false, false]);
    const { records } = await webVault.mask(
      W,
      refs.flatMap((r) => (r === null ? [] : [r])),
    );
    expect(records.map((r) => r.fields.buyer_username).sort()).toEqual(['P***1', 'P***2']);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(lines.filter((l) => l.includes('PIIMARK'))).toEqual([]);
    const [counts] = (await inW((c) => feedback.counts(c, {}))).filter(
      (c) => c.channelAccountId === id,
    );
    expect(counts?.readAt).toEqual(clock);
    expect(counts?.counts).toEqual({
      '30': { positive: 1, neutral: 0, negative: 1 },
      '180': { positive: 1, neutral: 1, negative: 1 },
      '365': { positive: 2, neutral: 1, negative: 1 },
    });
    // CS-3, ADR-107: the negative one of 2 days ago is news; the neutral one of 40 days ago is not.
    expect(await notices(id)).toEqual([
      {
        type: 'cs.negative_feedback',
        kind: 'ebay_feedback',
        id: (await negative(id)).id,
        open: true,
        params: { negative: true },
      },
    ]);
  });

  it('[CS-3][EBAY-8] a later read stops where nothing is new; a changed or removed one is found once a day', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const bad = await negative(id);
    calls.length = 0;
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    expect(await readFeedback(id)).toEqual({ read: 2, added: 0 });
    // One page and the counts.
    expect(calls.filter((c) => c === 'trading')).toHaveLength(2);

    await post('feedback', { account: seller, type: 'Neutral', comment: 'Slow', at: clock });
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    expect(await readFeedback(id)).toMatchObject({ added: 1 });
    expect((await notices(id)).filter((n) => n.open)).toHaveLength(2);

    // The buyer takes the negative one back: its notice ends, and the words stay.
    await post('feedback', { account: seller, id: bad.externalId, type: 'Withdrawn' });
    clock = new Date(clock.getTime() + 24 * HOUR_MS);
    await readFeedback(id);
    expect((await list(id)).find((f) => f.id === bad.id)).toMatchObject({
      rating: 'withdrawn',
      comment: 'Broken. Ring me on [removed]',
    });
    expect((await notices(id)).find((n) => n.id === bad.id)?.open).toBe(false);

    // eBay removes one: it goes after two full reads without it, as a page can slip meanwhile.
    await post('feedback', { account: seller, id: bad.externalId, remove: true });
    clock = new Date(clock.getTime() + 24 * HOUR_MS);
    await readFeedback(id);
    expect((await list(id)).some((f) => f.id === bad.id)).toBe(true);
    clock = new Date(clock.getTime() + 24 * HOUR_MS);
    await readFeedback(id);
    expect((await list(id)).some((f) => f.id === bad.id)).toBe(false);
    expect(await list(id)).toHaveLength(4);
  });

  it('[CS-3] a reply is shown on eBay once; a lost answer is looked up and never sent twice', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const r = await reply(id, 'Sorry & thank you: a new one is on its way');
    const stored = await root.query<{ payload: object }>(
      'SELECT payload FROM app.outbound_writes WHERE id = $1',
      [r.write],
    );
    // 7a: a reference only, neither the words nor a name.
    expect(stored.rows[0]?.payload).toEqual({ external_id: r.feedback.externalId });
    scenarios.set(EBAY, seller, 'lost_answer', 1);
    await sendWrite(r.write);
    expect((await negative(id)).reply?.state).toBe('sending');
    // A read meanwhile leaves the reply to its own write.
    await readFeedback(id);
    expect((await negative(id)).reply?.state).toBe('sending');
    calls.length = 0;
    await sendWrite(r.write);
    expect((await negative(id)).reply).toMatchObject({
      text: 'Sorry & thank you: a new one is on its way',
      state: 'sent',
    });
    // It was only looked up.
    expect(calls.filter((c) => c === 'trading')).toHaveLength(1);
    const again = await inW((c) =>
      feedback.startReply(c, r.feedback.id, { text: 'More', userId: user, at: clock }),
    );
    expect(again).toBe('taken');
    // The next read keeps who wrote it and when.
    await readFeedback(id);
    const { rows } = await root.query<{ by: string; at: Date }>(
      'SELECT reply_by AS by, reply_at AS at FROM app.ebay_feedback WHERE id = $1',
      [r.feedback.id],
    );
    expect(rows).toEqual([{ by: user, at: clock }]);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[CS-3] feedback eBay lists oldest first is read to the end, on the first read and later', async () => {
    const { id, seller } = await connect();
    scenarios.set(EBAY, seller, 'feedback_oldest_first');
    await readFeedback(id);
    expect(await list(id)).toHaveLength(4);
    await post('feedback', { account: seller, type: 'Negative', comment: 'Bad', at: clock });
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    expect(await readFeedback(id)).toMatchObject({ added: 1 });
    expect((await list(id))[0]).toMatchObject({ rating: 'negative', comment: 'Bad' });
    expect((await notices(id)).filter((n) => n.open)).toHaveLength(2);
  });

  it('[CS-3] a reply of two lines that eBay shows on one line is ours, and keeps who wrote it', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const r = await reply(id, 'Sorry.\nA new one is on its way');
    // It reached eBay, and its answer was lost.
    await post('feedback', {
      account: seller,
      id: r.feedback.externalId,
      response: 'Sorry. A new one is on its way',
    });
    await sendWrite(r.write);
    expect((await negative(id)).reply?.state).toBe('sent');
    await readFeedback(id);
    const { rows } = await root.query<{ by: string; at: Date }>(
      'SELECT reply_by AS by, reply_at AS at FROM app.ebay_feedback WHERE id = $1',
      [r.feedback.id],
    );
    expect(rows).toEqual([{ by: user, at: clock }]);
  });

  it('[DP-5][DP-8][CS-3] S5-20261223-01: a comment and a reply are stored in the same way', async () => {
    const { id, seller } = await connect();
    const buyer = 'PIIMARK-j.smith_88';
    const { id: externalId } = await post('feedback', {
      account: seller,
      type: 'Neutral',
      buyer,
      comment: `${buyer} here, write to PIIMARK-j@example.test or 07700.900.123`,
      at: clock,
    });
    await post('feedback', {
      account: seller,
      id: externalId,
      response: `Sorry ${buyer.toLowerCase()}, we wrote to PIIMARK-j@example.test and rang 07700 900123`,
    });
    const stored = async () => (await list(id)).find((f) => f.externalId === externalId);
    await readFeedback(id);
    expect(await stored()).toMatchObject({
      comment: '[removed] here, write to [removed] or [removed]',
      reply: { text: 'Sorry [removed], we wrote to [removed] and rang [removed]', state: 'sent' },
    });
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    // Nothing new on eBay: the next read stops at once, as it always did.
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    expect(await readFeedback(id)).toEqual({ read: 2, added: 0 });
    // Nor is anything left when the link to the buyer goes.
    clock = new Date(clock.getTime() + 31 * DAY_MS);
    await expire();
    await readFeedback(id);
    expect(await stored()).toMatchObject({ buyerRef: null });
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[DP-5][CS-3] S5-20261223-01: our own reply after a lost answer is still ours, and is stored in the same way', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const r = await reply(id, 'Sorry PIIMARK-buyer-2002.\nA new one is on its way');
    scenarios.set(EBAY, seller, 'lost_answer', 1);
    await sendWrite(r.write);
    expect((await negative(id)).reply?.state).toBe('sending');
    await sendWrite(r.write);
    expect((await negative(id)).reply?.state).toBe('sent');
    // eBay has it as it was typed.
    expect((await onEbay(seller)).find((f) => f.id === r.feedback.externalId)?.response).toContain(
      'PIIMARK-buyer-2002',
    );
    await readFeedback(id);
    const { rows } = await root.query<{ text: string; by: string; at: Date }>(
      `SELECT regexp_replace(reply_text, '\\s+', ' ', 'g') AS text, reply_by AS by, reply_at AS at
         FROM app.ebay_feedback WHERE id = $1`,
      [r.feedback.id],
    );
    expect(rows).toEqual([
      { text: 'Sorry [removed]. A new one is on its way', by: user, at: clock },
    ]);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    clock = new Date(clock.getTime() + 31 * DAY_MS);
    await expire();
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[DP-5][CS-3] S5-20261223-01: a sent reply does not wait for the next read', async () => {
    const { id } = await connect();
    await readFeedback(id);
    const r = await reply(id, 'Sorry PIIMARK-buyer-2002');
    await sendWrite(r.write);
    expect((await negative(id)).reply).toMatchObject({ text: 'Sorry [removed]', state: 'sent' });
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[DP-5][CS-3] S5-20261223-01: the next read does the same for a reply that failed', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const r = await reply(id, 'Sorry PIIMARK-buyer-2002');
    scenarios.set(EBAY, seller, 'feedback_refused', 1);
    await sendWrite(r.write);
    await readFeedback(id);
    expect((await negative(id)).reply).toMatchObject({ text: 'Sorry [removed]', state: 'failed' });
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[CS-3] a refused reply can be written again, and one written on eBay is never sent over', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const first = await reply(id, 'Sorry');
    scenarios.set(EBAY, seller, 'feedback_refused', 1);
    await sendWrite(first.write);
    expect((await negative(id)).reply?.state).toBe('failed');

    const second = await reply(id, 'Sorry about that');
    await post('feedback', {
      account: seller,
      id: first.feedback.externalId,
      response: 'Answered on eBay',
    });
    await sendWrite(second.write);
    expect((await negative(id)).reply?.state).toBe('failed');
    expect((await onEbay(seller)).find((f) => f.id === first.feedback.externalId)?.response).toBe(
      'Answered on eBay',
    );
    // The next read shows what buyers see.
    await readFeedback(id);
    expect((await negative(id)).reply).toEqual({
      text: 'Answered on eBay',
      byName: null,
      at: null,
      state: 'sent',
    });
  });

  it('[CS-3] feedback finds its order by the listing and the buyer, by reference only', async () => {
    const { id } = await connect();
    const listing = randomUUID();
    const order = async (ref: string, username: string, daysAgo: number) => {
      const { pii_ref } = await vault.ingest({
        workspace_id: W,
        kind: 'buyer_contact',
        channel_account_id: id,
        subject_type: 'order',
        subject_id: `${id}:${ref}`,
        fields: { name: 'PIIMARK-Buyer', channel_username: username },
      });
      const orderId = randomUUID();
      await root.query(
        `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, origin, provider,
                                 external_order_id, pii_subject, pii_ref, status, raw_status,
                                 placed_at, source_updated_at, tax_point_date, goods_pence,
                                 gross_pence, stock_moves, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'ebay', 'ebay', $5, $6, $7, 'dispatched', 'x', $8, now(),
                 current_date, 100, 100, false, $9, now())`,
        [
          W,
          orderId,
          company,
          id,
          ref,
          `${id}:${ref}`,
          pii_ref,
          new Date(clock.getTime() - daysAgo * DAY_MS),
          clock,
        ],
      );
      await root.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
                                      external_line_id, listing_id, quantity, unit_gross_pence,
                                      line_gross_pence, provisional_rate_bp, stored_unmapped,
                                      created_at)
         VALUES ($1, $2, $3, $4, 1, '1', $5, 1, 100, 100, 2000, false, now())`,
        [W, randomUUID(), company, orderId, listing],
      );
    };
    await root.query(
      `INSERT INTO app.listings (workspace_id, id, origin, channel_account_id, provider,
                                 external_sku, external_id, title, discovered_at, last_seen_at,
                                 updated_at)
       VALUES ($1, $2, 'ebay', $3, 'ebay', 'MOCK-MUG', '110000000201', 'Mock mug', now(), now(),
               now())`,
      [W, listing, id],
    );
    // Another buyer of the same listing is not the one, and an order placed later is not either.
    await order('26-OTHER', 'PIIMARK-someone-else', 5);
    await order('26-LATER', 'PIIMARK-buyer-2002', 1);
    await readFeedback(id);
    expect((await negative(id)).orderRef).toBeNull();
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    await order('26-MINE', 'PIIMARK-buyer-2002', 5);
    clock = new Date(clock.getTime() + 60_000);
    await readFeedback(id);
    expect(await negative(id)).toMatchObject({ orderRef: '26-MINE' });
  });

  it('[DP-5][DEL-1][AT-10] a name goes 30 days after the feedback, or is never kept for a buyer eBay deleted; the feedback stays', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const bad = await negative(id);
    clock = new Date(bad.leftAt.getTime() + 30 * DAY_MS - 60_000);
    await expire();
    expect((await negative(id)).buyerRef).toBe(bad.buyerRef);
    clock = new Date(bad.leftAt.getTime() + 30 * DAY_MS + 60_000);
    await expire();
    expect(await negative(id)).toMatchObject({ buyerRef: null, comment: bad.comment });
    // eBay still names the buyer, and a full read does not bring the name back.
    await readFeedback(id);
    expect((await negative(id)).buyerRef).toBeNull();

    const buyer = `PIIMARK-left-${randomUUID().slice(0, 8)}`;
    await webVault.ebayUserMatch({ username: buyer });
    const at = new Date(clock.getTime() - 60_000).toISOString();
    const { id: externalId } = await post('feedback', {
      account: seller,
      buyer,
      comment: 'Fine',
      at,
    });
    await readFeedback(id);
    // ADR-108: nor are the words of a buyer eBay deleted before the first read.
    expect((await list(id)).find((f) => f.externalId === externalId)).toMatchObject({
      rating: expect.any(String) as string,
      buyerRef: null,
      comment: null,
      commentRemoved: true,
    });
  });

  it('[CS-3][DEL-1][AT-10] a notice that comes while its feedback is being read takes the words too', async () => {
    const { id } = await connect();
    // The name is in the vault, and the feedback not yet in db-main, when the notice is carried out.
    const during = Object.assign(Object.create(vault) as VaultClient, {
      ingest: async (...args: Parameters<VaultClient['ingest']>) => {
        const kept = await vault.ingest(...args);
        await forget('ebay_account_deletion', [kept.pii_ref]);
        return kept;
      },
    });
    await readFeedback(id, during);
    // Every one whose name is still kept (30 days). An older one names nobody, so a notice cannot
    // find it, and its words stay.
    const kept = new Date(clock.getTime() - 30 * DAY_MS);
    const rows = await list(id);
    const recent = rows.filter((r) => r.leftAt > kept);
    expect(recent.length).toBeGreaterThan(1);
    for (const row of recent) expect(row).toMatchObject({ buyerRef: null, comment: null });
    const old = rows.filter((r) => r.leftAt <= kept);
    expect(old.map((r) => [r.comment, r.commentRemoved])).toEqual([
      ['It was late', false],
      [null, false],
    ]);
    expect((await negative(id)).commentRemoved).toBe(true);
    await readFeedback(id);
    expect(await negative(id)).toMatchObject({ comment: null, commentRemoved: true });
  });

  it('[CS-3][DEL-1] a rating that never had words is not marked removed when eBay deletes its buyer', async () => {
    const { id, seller } = await connect();
    await readFeedback(id);
    const silent = async (buyer: string) => {
      const at = new Date(clock.getTime() - 60_000).toISOString();
      const left = await post('feedback', { account: seller, buyer, comment: '', at });
      await readFeedback(id);
      const row = (await list(id)).find((f) => f.externalId === left.id);
      if (row === undefined) throw new Error('not read');
      return row;
    };
    const wordless = { buyerRef: null, comment: null, commentRemoved: false };
    // The notice comes after the read, and before it.
    const early = await silent(`PIIMARK-early-${randomUUID().slice(0, 8)}`);
    await forget('ebay_account_deletion', [early.buyerRef ?? '']);
    expect((await list(id)).find((f) => f.id === early.id)).toMatchObject(wordless);
    const gone = `PIIMARK-gone-${randomUUID().slice(0, 8)}`;
    clock = new Date(clock.getTime() + 2 * HOUR_MS);
    await webVault.ebayUserMatch({ username: gone });
    expect(await silent(gone)).toMatchObject(wordless);
  });

  it.each(['ebay_account_deletion', 'erasure'] as const)(
    '[CS-3][DEL-1][AT-10] %s: the comment and our reply go for good, the rating and date stay, and a waiting reply is dropped',
    async (trigger) => {
      const { id, seller } = await connect();
      await readFeedback(id);
      const { write, feedback: bad } = await reply(id, 'Sorry about that');
      expect(bad.comment).not.toBeNull();
      expect(bad.commentRemoved).toBe(false);
      await forget(trigger, [bad.buyerRef ?? '']);
      const removed = {
        rating: 'negative',
        leftAt: bad.leftAt,
        buyerRef: null,
        comment: null,
        reply: null,
        commentRemoved: true,
      };
      expect(await negative(id)).toMatchObject(removed);
      // The reply that waited is never sent.
      calls.length = 0;
      await sendWrite(write);
      expect(calls).toEqual([]);
      expect((await onEbay(seller)).find((f) => f.id === bad.externalId)?.response).toBeUndefined();
      expect(
        await inW((c) =>
          feedback.startReply(c, bad.id, { text: 'Again', userId: user, at: clock }),
        ),
      ).toBe('taken');

      // eBay still shows both, and has a reply of its own now: no later read brings any back.
      await post('feedback', { account: seller, id: bad.externalId, response: 'On eBay' });
      clock = new Date(clock.getTime() + DAY_MS);
      await readFeedback(id);
      expect(await negative(id)).toMatchObject(removed);
      // And it does not pass for a change, which would read all 12 months every time.
      const reads = async () => {
        clock = new Date(clock.getTime() + 2 * HOUR_MS);
        calls.length = 0;
        await readFeedback(id);
        return calls.length;
      };
      const other = await connect();
      await readFeedback(other.id);
      const plain = await (async () => {
        clock = new Date(clock.getTime() + 2 * HOUR_MS);
        calls.length = 0;
        await readFeedback(other.id);
        return calls.length;
      })();
      expect(await reads()).toBe(plain);
      expect(await negative(id)).toMatchObject(removed);
    },
  );

  it('[HLT-2][HLT-4][HLT-5] standards are kept per cycle; a worse level or rate raises its own notice and a better one ends it', async () => {
    const { id, seller } = await connect();
    expect(await readStandards(id)).toEqual({ current: true, projected: true });
    expect(calls.filter((c) => c === 'sell.analytics')).toHaveLength(2);
    expect(await card(id)).toMatchObject({
      readAt: clock,
      failedAt: null,
      current: { level: 'top_rated', metrics: { late_delivery_rate: { value: 2.4 } } },
      projected: {
        level: 'above_standard',
        metrics: { transaction_defect_rate: { value: 0.62, count: 8, of: 1302 } },
      },
    });
    // A first reading that is not below standard is no change.
    expect(await notices(id)).toEqual([]);

    await post('standards', { account: seller, cycle: 'CURRENT', level: 'BELOW_STANDARD' });
    await post('standards', {
      account: seller,
      cycle: 'PROJECTED',
      rates: { SHIPPING_MISS_RATE: ['7.10', 92, 1300, 'BELOW_STANDARD'] },
    });
    clock = new Date(clock.getTime() + DAY_MS);
    await readStandards(id);
    const raised = [
      { type: 'health.band_changed', kind: 'ebay_late_delivery_rate' },
      { type: 'health.status_changed', kind: 'channel_account' },
    ].map((n) => ({ ...n, id, params: { below_standard: true } }));
    const sorted = async () => (await notices(id)).sort((a, b) => a.type.localeCompare(b.type));
    expect(await sorted()).toEqual(raised.map((n) => ({ ...n, open: true })));

    // The same reading the next day is no news; better ones end both.
    clock = new Date(clock.getTime() + DAY_MS);
    await readStandards(id);
    expect(await notices(id)).toHaveLength(2);
    await post('standards', { account: seller, cycle: 'CURRENT', level: 'ABOVE_STANDARD' });
    await post('standards', {
      account: seller,
      cycle: 'PROJECTED',
      rates: { SHIPPING_MISS_RATE: ['2.10', 27, 1300, 'TOP_RATED'] },
    });
    clock = new Date(clock.getTime() + DAY_MS);
    await readStandards(id);
    expect((await notices(id)).filter((n) => n.open)).toEqual([]);
  });

  it('[HLT-2][EBAY-6] an account already read this London day is not read again: a put-off job costs no calls', async () => {
    const { id } = await connect();
    await readStandards(id);
    calls.length = 0;
    expect(await readStandards(id)).toEqual({ skipped: 'read_today' });
    expect(calls).toEqual([]);
    clock = new Date(clock.getTime() + DAY_MS);
    expect(await readStandards(id)).toEqual({ current: true, projected: true });
  });

  it('[HLT-4] an answer that cannot be read keeps the older figures and says when; no profile is no figures', async () => {
    const { id, seller } = await connect();
    await readStandards(id);
    const before = await card(id);
    clock = new Date(clock.getTime() + DAY_MS);
    scenarios.set(EBAY, seller, 'report_changed_format');
    expect(await readStandards(id)).toMatchObject({ code: 'provider.parser_failed' });
    expect(await card(id)).toEqual({ ...before, failedAt: clock });

    scenarios.clear();
    scenarios.set(EBAY, seller, 'no_seller_profile');
    clock = new Date(clock.getTime() + DAY_MS);
    expect(await readStandards(id)).toEqual({ current: false, projected: false });
    expect(await card(id)).toMatchObject({ current: null, projected: null, failedAt: null });
  });

  it('[CS-3][EBAY-5] a vault that is down loses nothing, and a revoked account stops with its notice', async () => {
    const { id, seller } = await connect();
    const down = new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x'.repeat(43) });
    expect(await readFeedback(id, down)).toBeInstanceOf(Error);
    expect(await list(id)).toEqual([]);
    expect(await readFeedback(id)).toEqual({ read: 4, added: 4 });
    scenarios.set(EBAY, seller, 'revoked');
    ports.tokens.invalidate(id);
    expect(await readFeedback(id)).toMatchObject({ code: 'provider.auth_failed' });
    expect(await readStandards(id)).toMatchObject({ code: 'provider.auth_failed' });
    expect((await card(id))?.failedAt).toBeNull();
  });
});
