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
  ebayChangeWrite,
  EbayFeedbackRepository,
  EbayInboxRepository,
  ebayReplyWrite,
  ErasureRequestRepository,
  migrateMain,
  NotificationRepository,
  OutboundWriteRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type EbayMessageRow,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  AuthFailed,
  ProviderHttp,
  type OutboundPorts,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import { GovernorWait, type JobQueue, type PreparingJob } from '@omnibridge/queue';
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
import {
  ebayMessageOperations,
  ebayMessagesHandler,
  ebayMessagesKeepHandler,
  ebaySettled,
  type EbayMessagesAdapter,
} from './ebay-messages.ts';
import { outboundSendHandler } from './outbound.ts';

const DAY_MS = 86_400_000;
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => (lines.push(line), true) },
});

/** T-1502 in the worker, against the eBay mock and a real vault: the inbox and what it sends. */
describe('eBay messages in the worker (CS-1, CS-2, DP-5)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let vaultServer: TestVault;
  let vault: VaultClient;
  let deletion: VaultClient;
  let webVault: VaultClient;
  let inbox: EbayInboxRepository;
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
  const kept: string[] = [];
  /** Vault records the read asked to have deleted. */
  const dropped: string[] = [];
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W }, fn);
  const adapter = () =>
    Promise.resolve(
      createEbayAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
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

  /** Collects the jobs that move a conversation's deletion date, and those that delete a record. */
  const keepQueue: Pick<JobQueue, 'send'> = {
    send: (_def, input) => {
      const p = input.payload as { conversation_id: string } | { scope: { pii_refs: string[] } };
      if ('scope' in p) dropped.push(...p.scope.pii_refs);
      else kept.push(p.conversation_id);
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const poll = (id: string, more: { threads?: number; vault?: VaultClient } = {}) =>
    ebayMessagesHandler({
      ports,
      adapter,
      inbox,
      vault: more.vault ?? vault,
      notifier: ports.notifier,
      queue: keepQueue,
      logger,
      ...(more.threads === undefined ? {} : { threadsPerRun: more.threads }),
    })
      .prepare(jobOf('ebay.messages', {}, id))
      .catch((err: unknown) => err);
  /** The jobs that move a conversation's deletion date, as the queue would run them. */
  const keepAll = async () => {
    const handler = ebayMessagesKeepHandler({ tenancy, inbox, vault, now: () => clock });
    for (const conversation_id of kept.splice(0)) {
      await handler.prepare(jobOf('ebay.messages_keep', { conversation_id }));
    }
  };
  const sendWrite = async (
    writeId: string,
    use: VaultClient = vault,
    ebay: () => Promise<EbayMessagesAdapter> = adapter,
  ) => {
    const outbound: OutboundPorts = {
      ...ports,
      writes: new OutboundWriteRepository(db.db),
      dispatch: () => Promise.resolve(),
    };
    const handler = outboundSendHandler({
      ports: outbound,
      operations: ebayMessageOperations({
        adapter: ebay,
        vault: use,
        inbox,
        tenancy,
        now: () => clock,
      }),
      settled: ebaySettled({
        inbox,
        feedback: new EbayFeedbackRepository(db.db),
        queue: keepQueue,
        now: () => clock,
      }),
      logger,
    });
    const job = jobOf('outbound.send', { write_id: writeId });
    const result = await handler.prepare(job);
    return inW((ctx) => handler.commit({ ...job, ctx }, result));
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
  const list = async (id: string, view: 'open' | 'unread' | 'archived' = 'open') =>
    (
      await inW((c) =>
        inbox.list(c, { channelAccountId: id, view }, { offset: 0, limit: 50 }, 10_001),
      )
    ).items;
  const thread = (conversationId: string) => inW((c) => inbox.thread(c, conversationId, 200));
  const byId = async (accountId: string, externalId: string) => {
    const all = [...(await list(accountId)), ...(await list(accountId, 'archived'))];
    const found = all.find((c) => c.externalId === externalId);
    if (found === undefined) throw new Error(`no ${externalId}`);
    return found;
  };
  const texts = async (conversationId: string) => {
    const t = await thread(conversationId);
    if (t === undefined || t.messages.length === 0) return [];
    const { messages } = await webVault.readConversation({
      workspaceId: W,
      conversationId,
      piiRefs: t.messages.map((m) => m.piiRef),
    });
    const of = new Map(messages.map((m) => [m.pii_ref, m.text]));
    return t.messages.map((m) => [m.sender, of.get(m.piiRef)]);
  };
  const buyerWrites = async (
    account: string,
    conversation: string,
    text: string,
    more: Record<string, string> = {},
  ) => {
    await fetch(`${mockUrl}/_mock/ebay/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account, conversation, text: `PIIMARK-${text}`, ...more }),
    });
  };
  const onEbay = async (account: string, conversation: string) => {
    const res = await fetch(
      `${mockUrl}/_mock/ebay/messages?account=${encodeURIComponent(account)}`,
    );
    const { conversations } = (await res.json()) as {
      conversations: {
        id: string;
        unread: number;
        archived: boolean;
        messages: { messageBody: string }[];
      }[];
    };
    const c = conversations.find((x) => x.id === conversation);
    return { ...c, texts: (c?.messages ?? []).map((m) => m.messageBody) };
  };
  /** A reply as the web app makes one: its text in the vault, its row, and its write. */
  const reply = async (accountId: string, externalId: string, text: string) => {
    const conversation = await byId(accountId, externalId);
    const { pii_ref } = await vault.ingest({
      workspace_id: W,
      kind: 'ebay_message',
      channel_account_id: accountId,
      subject_type: 'conversation',
      subject_id: conversation.id,
      fields: { message_body: text },
    });
    return inW(async (c) => {
      const added = await inbox.addReply(c, {
        conversationId: conversation.id,
        clientRef: randomUUID(),
        piiRef: pii_ref,
        userId: user,
        at: clock,
      });
      if (added === undefined || added === 'deleted') throw new Error('no reply');
      const write = await new OutboundWriteRepository(db.db).insert(
        c,
        ebayReplyWrite(conversation, added.message),
        clock,
      );
      await inbox.setReplyWrite(c, added.message.id, write.id);
      return { write: write.id, message: added.message, conversation };
    });
  };
  const messageOf = async (r: { conversation: { id: string }; message: EbayMessageRow }) =>
    (await thread(r.conversation.id))?.messages.find((m) => m.id === r.message.id);
  const deletionDeps = () => ({
    vault: deletion,
    log: new DeletionLog(db.db),
    erasures: new ErasureRequestRepository(db.db),
    logger,
    now: () => clock,
  });
  /** The nightly expiry run. */
  const expire = async () => {
    const handler = piiExpiryHandler(deletionDeps());
    const job = jobOf('pii.expiry', {});
    const result = await handler.prepare(job);
    await inW((ctx) => handler.commit({ ...job, ctx }, result));
  };
  /** One deletion run through the vault and db-main, as the worker's job does it. */
  const forget = async (trigger: 'ebay_account_deletion' | 'erasure', refs: string[]) => {
    const handler = piiDeleteHandler(deletionDeps());
    const scope = { type: 'refs' as const, pii_refs: refs };
    const job = jobOf('pii.delete', { trigger, scope });
    const result = await handler.prepare(job);
    await inW((ctx) => handler.commit({ ...job, ctx }, result));
  };
  const notices = async (accountId: string) =>
    (
      await root.query<{ kind: string; id: string; open: boolean }>(
        `SELECT record_kind AS kind, record_id AS id, resolved_at IS NULL AS open
           FROM app.notifications WHERE channel_account_id = $1 AND type = 'cs.ebay_message'`,
        [accountId],
      )
    ).rows;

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
    inbox = new EbayInboxRepository(db.db);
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
      await new WorkspaceRepository(db.db).create(c, { name: 'eBay messages test' });
      await new UserRepository(db.db).create(c, {
        id: user,
        email: `${user}@example.test`,
        name: 'Sam Packer',
      });
    });
    company = await inW((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Msg Ltd',
        tradingName: 'Msg',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
  }, 300_000);

  beforeEach(() => {
    clock = new Date();
    calls.length = 0;
    kept.length = 0;
    dropped.length = 0;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await vaultServer.close();
    await db.destroy();
    await root.end();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[CS-1][DP-5] the first read brings 30 days: text and names in the vault, nothing of them in db-main', async () => {
    const { id } = await connect();
    expect(await poll(id)).toEqual({ conversations: 3, fetched: 3 });
    expect((await list(id)).map((c) => [c.externalId, c.unread, c.lastMessageFrom])).toEqual([
      ['MOCK-CV-1', 1, 'buyer'],
      ['MOCK-CV-2', 0, 'seller'],
    ]);
    expect((await list(id, 'archived')).map((c) => c.externalId)).toEqual(['MOCK-CV-3']);
    const parcel = await byId(id, 'MOCK-CV-1');
    expect(parcel.itemId).toBe('MOCK-L-1');
    expect(await texts(parcel.id)).toEqual([
      ['buyer', 'PIIMARK-Hello, when will my parcel arrive?'],
      ['seller', 'It left today, so by Thursday.'],
      ['buyer', 'PIIMARK-It is not here yet. Can you check?'],
    ]);
    const colour = await thread((await byId(id, 'MOCK-CV-2')).id);
    expect(colour?.messages.map((m) => m.attachments)).toEqual([1, 0]);
    // The buyer's name masks the same from either side's newest message.
    const refs = [parcel.buyerRef ?? '', (await byId(id, 'MOCK-CV-2')).buyerRef ?? ''];
    const { records } = await webVault.mask(W, refs);
    expect(records.map((r) => r.fields.sender_username ?? r.fields.buyer_username)).toEqual([
      'P***1',
      'P***2',
    ]);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(lines.filter((l) => l.includes('PIIMARK'))).toEqual([]);
    // History is not news.
    expect(await notices(id)).toEqual([]);
    // Every message goes 30 days after the last thing written.
    const { rows } = await inVault(
      `SELECT DISTINCT delete_after FROM vault.records WHERE subject_id = $1`,
      [parcel.id],
    );
    expect(rows).toEqual([
      { delete_after: new Date(parcel.lastMessageAt.getTime() + 30 * DAY_MS) },
    ]);
  });

  /** Raw SQL in the vault's database, in this workspace. */
  const inVault = async (text: string, params: unknown[]) => {
    const pool = new pg.Pool({ ...pii.connection('vault_owner'), max: 1 });
    try {
      const c = await pool.connect();
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.workspace_id', $1, true)`, [W]);
      const res = await c.query<Record<string, unknown>>(text, params);
      await c.query('COMMIT');
      c.release();
      return res;
    } finally {
      await pool.end();
    }
  };

  it('[CS-1][EBAY-8] later reads fetch only what is new, raise one notice, and move the deletion date', async () => {
    const { id, seller } = await connect();
    await poll(id);
    await keepAll();
    calls.length = 0;
    clock = new Date(clock.getTime() + 15 * 60_000);
    expect(await poll(id)).toEqual({ conversations: 0, fetched: 0 });
    // One call: nothing was written in that time.
    expect(calls.filter((c) => c !== 'identity.user_token')).toEqual(['commerce.message']);

    await buyerWrites(seller, 'MOCK-CV-2', 'One more thing', { at: clock.toISOString() });
    clock = new Date(clock.getTime() + 15 * 60_000);
    expect(await poll(id)).toMatchObject({ fetched: 1 });
    const c = await byId(id, 'MOCK-CV-2');
    expect(c).toMatchObject({ unread: 1, lastMessageFrom: 'buyer' });
    expect(await notices(id)).toEqual([{ kind: 'ebay_conversation', id: c.id, open: true }]);
    await keepAll();
    const { rows } = await inVault(
      `SELECT DISTINCT delete_after FROM vault.records WHERE subject_id = $1`,
      [c.id],
    );
    expect(rows).toEqual([{ delete_after: new Date(c.lastMessageAt.getTime() + 30 * DAY_MS) }]);
    expect((await thread(c.id))?.messages).toHaveLength(3);
  });

  it('[CS-1] what the seller reads or archives on eBay shows here within the hour, and ends its notice', async () => {
    const { id, seller } = await connect();
    await poll(id);
    await buyerWrites(seller, 'MOCK-CV-2', 'Hello again', { at: clock.toISOString() });
    clock = new Date(clock.getTime() + 60_000);
    await poll(id);
    const token = await (await adapter()).authenticate(new Secret(seller));
    await (await adapter()).updateConversation(token, 'MOCK-CV-2', { read: true });
    await (await adapter()).updateConversation(token, 'MOCK-CV-1', { archived: true });
    clock = new Date(clock.getTime() + 61 * 60_000);
    await poll(id);
    expect((await byId(id, 'MOCK-CV-2')).unread).toBe(0);
    expect((await byId(id, 'MOCK-CV-1')).archived).toBe(true);
    expect((await notices(id)).map((n) => n.open)).toEqual([false]);
  });

  it('[CS-1] a long first read stops for a minute and goes on where it was; its age stays empty till then', async () => {
    const { id } = await connect();
    expect(await poll(id, { threads: 2 })).toBeInstanceOf(GovernorWait);
    expect(await list(id)).toHaveLength(2);
    expect((await inW((c) => inbox.account(c, id))).readAt).toBeNull();
    expect(await poll(id, { threads: 2 })).toEqual({ conversations: 3, fetched: 1 });
    expect((await inW((c) => inbox.account(c, id))).readAt).toEqual(clock);
  });

  it('[CS-1] a reply reaches the buyer once, also when eBay’s answer is lost', async () => {
    const { id, seller } = await connect();
    await poll(id);
    const sent = await reply(id, 'MOCK-CV-1', 'It arrives on Friday.');
    expect(await sendWrite(sent.write)).toEqual({ sent: true });
    expect(await messageOf(sent)).toMatchObject({ state: 'sent' });
    expect(kept).toContain(sent.conversation.id);
    // Read again: the reply is not stored a second time.
    clock = new Date(clock.getTime() + 60_000);
    await poll(id);
    expect((await thread(sent.conversation.id))?.messages).toHaveLength(4);

    // The same words again, with the answer lost: found in the thread, and not sent twice.
    scenarios.set('ebay', seller, 'lost_answer', 1);
    const lost = await reply(id, 'MOCK-CV-1', 'It arrives on Friday.');
    expect(await sendWrite(lost.write)).toEqual({ deferred: 'retry' });
    expect(await sendWrite(lost.write)).toEqual({ sent: true });
    expect(await messageOf(lost)).toMatchObject({ state: 'sent' });
    const held = (await onEbay(seller, 'MOCK-CV-1')).texts;
    expect(held.filter((t) => t === 'It arrives on Friday.')).toHaveLength(2);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[CS-1] a reply eBay refused, or never confirmed, ends failed and is not sent again', async () => {
    const { id, seller } = await connect();
    await poll(id);
    scenarios.set('ebay', seller, 'message_refused', 1);
    const refused = await reply(id, 'MOCK-CV-1', 'Refused words');
    expect(await sendWrite(refused.write)).toHaveProperty('failed');
    expect(await messageOf(refused)).toMatchObject({ state: 'failed' });

    // An attempt that may have reached eBay (its worker died), and eBay does not show it.
    const dead = await reply(id, 'MOCK-CV-1', 'Maybe sent');
    await root.query('UPDATE app.outbound_writes SET attempts = 1 WHERE id = $1', [dead.write]);
    expect(await sendWrite(dead.write)).toEqual({ failed: 'provider.rejected' });
    expect(await messageOf(dead)).toMatchObject({ state: 'failed' });
    const held = (await onEbay(seller, 'MOCK-CV-1')).texts;
    expect(held).not.toContain('Refused words');
    expect(held).not.toContain('Maybe sent');
  });

  it('[CS-1] a token refused first and then a lost answer: the reply is looked up, never sent twice', async () => {
    const { id, seller } = await connect();
    await poll(id);
    const r = await reply(id, 'MOCK-CV-1', 'Sent only once');
    let refused = 0;
    // The cached token ran out: eBay answers 401 once, and the same run renews it and sends.
    const expired = async (): Promise<EbayMessagesAdapter> => {
      const real = await adapter();
      return {
        ...real,
        sendMessage: (...args) =>
          (refused += 1) === 1
            ? Promise.reject(new AuthFailed('ebay', false))
            : real.sendMessage(...args),
      };
    };
    scenarios.set('ebay', seller, 'lost_answer', 1);
    expect(await sendWrite(r.write, vault, expired)).toEqual({ deferred: 'retry' });
    expect(refused).toBe(2);
    expect(await sendWrite(r.write)).toEqual({ sent: true });
    expect(await messageOf(r)).toMatchObject({ state: 'sent' });
    const held = (await onEbay(seller, 'MOCK-CV-1')).texts;
    expect(held.filter((t) => t === 'Sent only once')).toHaveLength(1);
  });

  it('[CS-1] a reply of two lines that eBay shows on one line is still found', async () => {
    const { id, seller } = await connect();
    await poll(id);
    const r = await reply(id, 'MOCK-CV-1', 'It ships today.\n\nThank you');
    // It reached eBay, and the worker died before it knew.
    await fetch(`${mockUrl}/_mock/ebay/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: seller,
        conversation: 'MOCK-CV-1',
        from: 'seller',
        text: 'It ships today. Thank you',
        at: clock,
      }),
    });
    await root.query('UPDATE app.outbound_writes SET attempts = 1 WHERE id = $1', [r.write]);
    expect(await sendWrite(r.write)).toEqual({ sent: true });
    expect(await messageOf(r)).toMatchObject({ state: 'sent' });
  });

  it('[CS-1] one message that cannot be read is left out and reported; the rest of the inbox comes', async () => {
    const { id, seller } = await connect();
    await buyerWrites(seller, 'MOCK-CV-2', 'no id', {
      messageId: '',
      at: new Date(clock.getTime() - 28 * 3_600_000).toISOString(),
    });
    // The list shows the thread's last message, so a readable one follows.
    await buyerWrites(seller, 'MOCK-CV-2', 'after it');
    expect(await poll(id)).toMatchObject({ conversations: 3, fetched: 3 });
    const c = await byId(id, 'MOCK-CV-2');
    expect((await thread(c.id))?.messages).toHaveLength(3);
    expect((await texts(c.id)).flat()).toContain('PIIMARK-after it');
    expect((await inW((ctx) => inbox.account(ctx, id))).readAt).toEqual(clock);
    const { rows } = await root.query(
      `SELECT 1 FROM app.platform_notifications WHERE type = 'platform.report_failure'
          AND record_kind = 'parser_ebay_message'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('[CS-1] a reply waits for the vault without using an attempt, and fails once its text is gone', async () => {
    const { id, seller } = await connect();
    await poll(id);
    const waiting = await reply(id, 'MOCK-CV-1', 'Later words');
    const down = new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x'.repeat(43) });
    calls.length = 0;
    expect(await sendWrite(waiting.write, down)).toEqual({ deferred: 'pending' });
    expect(calls).not.toContain('commerce.message');
    expect(await sendWrite(waiting.write)).toEqual({ sent: true });
    expect((await onEbay(seller, 'MOCK-CV-1')).texts).toContain('Later words');

    const gone = await reply(id, 'MOCK-CV-1', 'Gone words');
    await deletion.delete({
      workspace_id: W,
      run_id: randomUUID(),
      trigger: 'erasure',
      scope: { type: 'refs', pii_refs: [gone.message.piiRef] },
    });
    expect(await sendWrite(gone.write)).toEqual({ failed: 'provider.rejected' });
  });

  it('[CS-1] read and archived go to eBay; an older change that was replaced does not', async () => {
    const { id, seller } = await connect();
    await poll(id);
    const c = await byId(id, 'MOCK-CV-1');
    const change = (set: { read?: boolean; archived?: boolean }, which: 'read' | 'archived') =>
      inW(async (ctx) => {
        await inbox.update(ctx, c.id, set, clock);
        const value = which === 'read' ? set.read === true : set.archived === true;
        const write = await new OutboundWriteRepository(db.db).insert(
          ctx,
          ebayChangeWrite(c, which, value),
          clock,
        );
        await inbox.setChangeWrite(ctx, c.id, which, write.id);
        return write.id;
      });
    await sendWrite(await change({ archived: true }, 'archived'));
    expect(await onEbay(seller, 'MOCK-CV-1')).toMatchObject({ archived: true, unread: 1 });
    const read = await change({ read: true }, 'read');
    const unread = await change({ read: false }, 'read');
    calls.length = 0;
    await sendWrite(read);
    expect(calls).not.toContain('commerce.message');
    await sendWrite(unread);
    expect(await onEbay(seller, 'MOCK-CV-1')).toMatchObject({ unread: 1 });
  });

  it('[CS-2][DEL-1][AT-8] 30 days after the last message the text is gone everywhere, and no read brings it back', async () => {
    const { id, seller } = await connect();
    await poll(id);
    await keepAll();
    const c = await byId(id, 'MOCK-CV-1');
    clock = new Date(c.lastMessageAt.getTime() + 30 * DAY_MS - 60_000);
    await expire();
    expect((await thread(c.id))?.messages).toHaveLength(3);
    clock = new Date(c.lastMessageAt.getTime() + 30 * DAY_MS + 60_000);
    await expire();
    expect((await thread(c.id))?.messages).toEqual([]);
    const { rows } = await inVault('SELECT 1 FROM vault.records WHERE subject_id = $1', [c.id]);
    expect(rows).toEqual([]);

    // The buyer writes again: eBay's thread still has the old text, and only the new is kept.
    await buyerWrites(seller, 'MOCK-CV-1', 'Still waiting', { at: clock.toISOString() });
    clock = new Date(clock.getTime() + 60_000);
    await poll(id);
    expect(await texts(c.id)).toEqual([['buyer', 'PIIMARK-Still waiting']]);
    expect((await thread(c.id))?.conversation.olderOnEbay).toBe(true);
  });

  it('[CS-2][DP-5] in a conversation that stays active, a message goes 90 days after it was written, and no read brings it back', async () => {
    const { id, seller } = await connect();
    const start = clock;
    const at = (days: number) => new Date(start.getTime() + days * DAY_MS);
    const written: string[] = [];
    // The buyer writes every 25 days, so the conversation never rests for 30.
    for (const day of [0, 25, 50, 75]) {
      clock = at(day);
      await buyerWrites(seller, 'CV-LONG', `Day ${String(day)}`, { at: clock.toISOString() });
      clock = new Date(clock.getTime() + 60_000);
      await poll(id);
      await keepAll();
      await expire();
      written.push(`PIIMARK-Day ${String(day)}`);
      const c = await byId(id, 'CV-LONG');
      expect((await texts(c.id)).map(([, text]) => text)).toEqual(written);
      expect((await thread(c.id))?.conversation.olderOnEbay).toBe(false);
    }
    const c = await byId(id, 'CV-LONG');
    // Never later than 90 days after it was written; the ones after it, 30 days after the last.
    const { rows } = await inVault(
      'SELECT delete_after FROM vault.records WHERE subject_id = $1 ORDER BY delete_after',
      [c.id],
    );
    const dates = rows.map((r) => (r as { delete_after: Date }).delete_after.getTime());
    expect(dates).toHaveLength(4);
    expect(dates[0]).toBeLessThanOrEqual(at(90).getTime());
    expect(dates[0]).toBeGreaterThan(at(88).getTime());
    expect(dates.slice(1)).toEqual([105, 105, 105].map((d) => at(d).getTime()));

    clock = at(90);
    await expire();
    const left = [
      ['buyer', 'PIIMARK-Day 25'],
      ['buyer', 'PIIMARK-Day 50'],
      ['buyer', 'PIIMARK-Day 75'],
    ];
    expect(await texts(c.id)).toEqual(left);
    // The thread says so at once (S2's "Older messages are on eBay"), and is not a deleted one.
    expect((await thread(c.id))?.conversation).toMatchObject({ olderOnEbay: true });
    expect((await byId(id, 'CV-LONG')).buyerRef).not.toBeNull();

    // A new message has the whole thread read again.
    await buyerWrites(seller, 'CV-LONG', 'Day 90', { at: clock.toISOString() });
    clock = new Date(clock.getTime() + 2 * 3_600_000);
    await poll(id);
    await keepAll();
    expect(await texts(c.id)).toEqual([...left, ['buyer', 'PIIMARK-Day 90']]);
  });

  it('[CS-2][DP-5] a message past its 90 days goes at once, also when the vault had a later date for it', async () => {
    const { id, seller } = await connect();
    const start = clock;
    const at = (days: number) => new Date(start.getTime() + days * DAY_MS);
    for (const day of [0, 25, 50, 75]) {
      clock = at(day);
      await buyerWrites(seller, 'CV-LATE', `Day ${String(day)}`, { at: clock.toISOString() });
      clock = new Date(clock.getTime() + 60_000);
      await poll(id);
    }
    const c = await byId(id, 'CV-LATE');
    // As a version without the limit left it: 30 days after the last message.
    await inVault('UPDATE vault.records SET delete_after = $2 WHERE subject_id = $1', [
      c.id,
      at(105),
    ]);
    clock = at(91);
    await buyerWrites(seller, 'CV-LATE', 'Day 91', { at: clock.toISOString() });
    clock = new Date(clock.getTime() + 60_000);
    await poll(id);
    await keepAll();
    clock = new Date(clock.getTime() + 60_000);
    await expire();
    expect((await texts(c.id)).map(([, text]) => text)).toEqual(
      [25, 50, 75, 91].map((day) => `PIIMARK-Day ${String(day)}`),
    );
  });

  it('[CS-2][DP-5] a first read leaves out what was written more than 90 days ago', async () => {
    const { id, seller } = await connect();
    const ago = (days: number) => new Date(clock.getTime() - days * DAY_MS).toISOString();
    await buyerWrites(seller, 'CV-OLD', 'Long ago', { at: ago(91) });
    await buyerWrites(seller, 'CV-OLD', 'Within it', { at: ago(80) });
    await buyerWrites(seller, 'CV-OLD', 'Today', { at: ago(0) });
    clock = new Date(clock.getTime() + 60_000);
    await poll(id);
    const c = await byId(id, 'CV-OLD');
    expect(await texts(c.id)).toEqual([
      ['buyer', 'PIIMARK-Within it'],
      ['buyer', 'PIIMARK-Today'],
    ]);
    expect((await thread(c.id))?.conversation.olderOnEbay).toBe(true);
  });

  it.each([
    ['names no recipient', { recipient: '' }],
    ['carries the seller’s name from before a rename', { sender: 'PIIMARK-old-shop' }],
  ])(
    '[DEL-1][DEL-4][AT-10][CS-2] S5-20261223-02: a message that %s goes with its buyer’s others',
    async (_what, names) => {
      const { id, seller } = await connect();
      const buyer = `PIIMARK-one-${randomUUID().slice(0, 8)}`;
      const ago = (minutes: number) => new Date(clock.getTime() - minutes * 60_000).toISOString();
      await buyerWrites(seller, 'CV-ONE', 'Where is it?', { buyer, at: ago(9) });
      await buyerWrites(seller, 'CV-ONE', 'Dear Jane, 1 Test St noted', {
        from: 'seller',
        at: ago(6),
        ...names,
      });
      await buyerWrites(seller, 'CV-TWO', 'Somebody else', { buyer: `${buyer}-b`, at: ago(3) });
      await poll(id);
      const [one, two] = [await byId(id, 'CV-ONE'), await byId(id, 'CV-TWO')];
      expect(await texts(one.id)).toHaveLength(2);

      // An erasure request finds the same records.
      const asked = await webVault.search({
        workspaceId: W,
        purpose: 'erasure',
        query: { buyer },
      });
      expect(asked.matches).toHaveLength(2);
      const notice = await webVault.ebayUserMatch({ username: buyer });
      const refs = notice.workspaces.flatMap((w) => w.matches.map((m) => m.pii_ref));
      expect(refs.sort()).toEqual(asked.matches.map((m) => m.pii_ref).sort());
      await forget('ebay_account_deletion', refs);
      expect(await texts(one.id)).toEqual([]);
      const { rows } = await inVault('SELECT 1 FROM vault.records WHERE subject_id = $1', [one.id]);
      expect(rows).toEqual([]);
      expect(await texts(two.id)).toHaveLength(1);

      // Nor does the next full read bring it back.
      clock = new Date(clock.getTime() + 2 * 3_600_000);
      await poll(id);
      expect(await texts(one.id)).toEqual([]);
    },
  );

  it('[DP-5][AT-10] a deleted buyer’s messages are never stored again', async () => {
    const { id, seller } = await connect();
    const buyer = `PIIMARK-left-${randomUUID().slice(0, 8)}`;
    const at = new Date(clock.getTime() - 60_000).toISOString();
    await webVault.ebayUserMatch({ username: buyer });
    await buyerWrites(seller, 'CV-LEFT', 'Hello', { buyer, at });
    await poll(id);
    const c = await byId(id, 'CV-LEFT');
    expect(c.buyerRef).toBeNull();
    const { rows } = await inVault('SELECT 1 FROM vault.records WHERE subject_id = $1', [c.id]);
    expect(rows).toEqual([]);
    // The next read does not ask eBay for that thread again.
    clock = new Date(clock.getTime() + 60_000);
    expect(await poll(id)).toMatchObject({ fetched: 0 });
  });

  it('[DP-5][DEL-1][AT-10] S5-20261223-02: nor is a message in their conversation that names nobody', async () => {
    const { id, seller } = await connect();
    const buyer = `PIIMARK-left-${randomUUID().slice(0, 8)}`;
    const ago = (minutes: number) => new Date(clock.getTime() - minutes * 60_000).toISOString();
    await webVault.ebayUserMatch({ username: buyer });
    const ours = { from: 'seller', recipient: '' };
    await buyerWrites(seller, 'CV-LEFT-2', 'Dear Jane', { ...ours, buyer, at: ago(9) });
    await buyerWrites(seller, 'CV-LEFT-2', 'Where is it?', { at: ago(6) });
    await buyerWrites(seller, 'CV-LEFT-2', '1 Test St noted', { ...ours, at: ago(3) });
    await poll(id);
    const c = await byId(id, 'CV-LEFT-2');
    expect(c.buyerRef).toBeNull();
    if (dropped.length > 0) await forget('ebay_account_deletion', dropped.splice(0));
    const { rows } = await inVault('SELECT 1 FROM vault.records WHERE subject_id = $1', [c.id]);
    expect(rows).toEqual([]);
    clock = new Date(clock.getTime() + 60_000);
    expect(await poll(id)).toMatchObject({ fetched: 0 });
  });

  it('[CS-1] a conversation finds its order by the listing and the buyer, by reference only', async () => {
    const { id } = await connect();
    await poll(id);
    const listing = randomUUID();
    const order = async (ref: string, username: string) => {
      const orderId = randomUUID();
      const { pii_ref } = await vault.ingest({
        workspace_id: W,
        kind: 'buyer_contact',
        channel_account_id: id,
        subject_type: 'order',
        subject_id: `${id}:${ref}`,
        fields: { name: 'PIIMARK-Buyer', channel_username: username },
      });
      await root.query(
        `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, origin, provider,
                                 external_order_id, pii_subject, pii_ref, status, raw_status,
                                 placed_at, source_updated_at, tax_point_date, goods_pence,
                                 gross_pence, stock_moves, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'ebay', 'ebay', $5, $6, $7, 'dispatched', 'x', now(), now(),
                 current_date, 100, 100, false, now(), now())`,
        [W, orderId, company, id, ref, `${id}:${ref}`, pii_ref],
      );
      await root.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
                                      external_line_id, listing_id, quantity, unit_gross_pence,
                                      line_gross_pence, provisional_rate_bp, stored_unmapped,
                                      created_at)
         VALUES ($1, $2, $3, $4, 1, '1', $5, 1, 100, 100, 2000, false, now())`,
        [W, randomUUID(), company, orderId, listing],
      );
      return orderId;
    };
    await root.query(
      `INSERT INTO app.listings (workspace_id, id, origin, channel_account_id, provider,
                                 external_sku, external_id, title, discovered_at, last_seen_at,
                                 updated_at)
       VALUES ($1, $2, 'ebay', $3, 'ebay', 'MOCK-SKU-1', 'MOCK-L-1', 'Mock bowl', now(), now(),
               now())`,
      [W, listing, id],
    );
    await order('25-OTHER', 'PIIMARK-someone-else');
    await poll(id);
    expect((await byId(id, 'MOCK-CV-1')).orderRef).toBeNull();
    clock = new Date(Date.now() + 1000);
    await order('25-MINE', 'PIIMARK-buyer-1001');
    await poll(id);
    expect(await byId(id, 'MOCK-CV-1')).toMatchObject({
      orderRef: '25-MINE',
      itemTitle: 'Mock bowl',
    });
  });

  it('[CS-1][EBAY-5] a revoked account stops with its notice; a vault that is down loses nothing', async () => {
    const { id, seller } = await connect();
    const down = new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x'.repeat(43) });
    expect(await poll(id, { vault: down })).toBeInstanceOf(Error);
    expect(await list(id)).toEqual([]);
    expect(await poll(id)).toMatchObject({ fetched: 3 });
    scenarios.set('ebay', seller, 'revoked');
    ports.tokens.invalidate(id);
    expect(await poll(id)).toMatchObject({ code: 'provider.auth_failed' });
  });
});
