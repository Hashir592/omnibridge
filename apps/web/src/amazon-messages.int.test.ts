import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifier, type TenantContext } from '@omnibridge/core';
import {
  AmazonAccountRepository,
  AmazonInboxRepository,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  DeletionLog,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  OrderReads,
  OutboundWriteRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import {
  scanDatabaseForMarkers,
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  type RoleCluster,
} from '@omnibridge/testkit';
import { VaultClient } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestVault, type TestVault } from '../../pii-vault/src/testing.ts';
import { buildWebApp } from './app.ts';

const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => (lines.push(line), true) },
});
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const APP = 'https://app.omnibridge.test';
const HOUR = 3_600_000;
const BUYER = 'piimark-k3jx94@marketplace.amazon.co.uk';

interface Conversation {
  id: string;
  buyer_masked: string | null;
  content: string;
  reply_due_at: string | null;
}
interface Message {
  from: string;
  text: string;
  attachments: { id: string; filename: string; state: string }[];
}

/** T-1803 on real PostgreSQL and a real vault: the Amazon inbox as S2's screens call it. */
describe('Amazon buyer message routes (CS-6, DP-5, DP-7)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let vaultServer: TestVault;
  let worker: VaultClient;
  let inbox: AmazonInboxRepository;
  let server: ReturnType<typeof buildWebApp>;
  let deaf: ReturnType<typeof buildWebApp>;
  let dispatched: string[] = [];
  let jobs: { type: string; account: string | undefined; payload: unknown }[] = [];
  let clock = new Date();
  const W = { id: randomUUID(), admin: randomUUID(), packer: randomUUID() };
  const company = { a: '', b: '' };
  const account = { a: '', b: '' };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const ask = (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
    { as = W.admin, on = server }: { as?: string; on?: typeof server } = {},
  ) =>
    on.inject({
      method,
      url: `/api${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W.id, userId: as, sessionId: `s-${as}` }),
        origin: APP,
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const call = async (...args: Parameters<typeof ask>) => {
    const res = await ask(...args);
    return { status: res.statusCode, body: res.json<Record<string, unknown>>(), text: res.body };
  };
  const INBOX = '/customer-service/amazon/conversations';

  /** A conversation as the worker stores one: its words and file in the vault, the rest here. */
  const seed = async (over: { hoursAgo?: number; where?: 'a' | 'b' } = {}) => {
    const where = over.where ?? 'a';
    const id = randomUUID();
    const at = new Date(clock.getTime() - (over.hoursAgo ?? 1) * HOUR);
    const { pii_ref } = await worker.ingest({
      workspace_id: W.id,
      kind: 'amazon_message',
      channel: 'amazon',
      channel_account_id: account[where],
      subject_type: 'conversation',
      subject_id: id,
      placed_at: at.toISOString(),
      delete_after: new Date(clock.getTime() + 720 * HOUR).toISOString(),
      fields: {
        message_body: 'PIIMARK-Where is it?',
        subject: 'PIIMARK-Question',
        sender_address: BUYER,
        file_names: JSON.stringify(['PIIMARK-photo.txt', 'PIIMARK-bad.exe']),
      },
    });
    const content = Buffer.from('PIIMARK-file');
    const file = { id: randomUUID(), contentType: 'text/plain', sizeBytes: content.length };
    const bad = { ...file, id: randomUUID() };
    await worker.storeMessageFile({
      workspaceId: W.id,
      fileId: file.id,
      piiRef: pii_ref,
      content,
    });
    await inW((ctx) =>
      inbox.store(
        ctx,
        { channelAccountId: account[where], companyId: company[where] },
        {
          conversationId: id,
          externalId: randomUUID().replaceAll('-', '').repeat(2),
          writtenAt: at,
          orderId: null,
          piiRef: pii_ref,
          files: [
            { ...file, state: 'clean' },
            { ...bad, state: 'infected' },
          ],
          filesLeftOut: 1,
        },
        clock,
      ),
    );
    await inW((ctx) =>
      new Notifier({ store: new NotificationRepository(db.db) }).raise(ctx, {
        type: 'cs.amazon_message',
        record: { kind: 'amazon_conversation', id },
        companyId: company[where],
        channelAccountId: account[where],
      }),
    );
    return { id, at, piiRef: pii_ref, file: file.id, bad: bad.id };
  };
  const noticeOpen = async (id: string) =>
    (
      await root.query(
        `SELECT 1 FROM app.notifications
          WHERE type = 'cs.amazon_message' AND record_id = $1 AND resolved_at IS NULL`,
        [id],
      )
    ).rows.length > 0;
  const writes = async () =>
    (
      await root.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM app.outbound_writes
          WHERE operation = 'amazon.message_reply' ORDER BY created_at, id`,
      )
    ).rows;
  const audits = async (action: string) =>
    (
      await root.query<{ entity_id: string; actor: string }>(
        `SELECT entity_id, user_id AS actor FROM app.audit_events WHERE action = $1`,
        [action],
      )
    ).rows;
  const connect = (key: 'a' | 'b', on: boolean) =>
    root.query(`UPDATE app.amazon_accounts SET checked_at = $2 WHERE channel_account_id = $1`, [
      account[key],
      on ? clock : null,
    ]);

  beforeAll(async () => {
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    root = new pg.Pool({ connectionString: main.container.getConnectionUri(), max: 1 });
    vaultServer = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
      labelsDir: mkdtempSync(join(tmpdir(), 'ob-labels-')),
    });
    worker = new VaultClient({ baseUrl: vaultServer.baseUrl, token: vaultServer.tokens.worker });
    db = createMainDb({ ...main.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    inbox = new AmazonInboxRepository(db.db);
    const app = (vault: VaultClient) =>
      buildWebApp({
        logger,
        version: '0',
        checks,
        tenancy,
        ...stubAuth(),
        amazonMessages: {
          inbox,
          vault,
          connections: {
            get: async (ctx, id, at) => {
              const c = await new ConnectionRepository(db.db, { environment: 'mock' }).get(
                ctx,
                id,
                at,
              );
              // No refresh token in this test: only Amazon's own check of the account counts.
              return c === undefined ? undefined : { ...c, status: 'active' as const };
            },
          },
          accounts: new AmazonAccountRepository(db.db, { environment: 'mock' }),
          outbound: {
            enqueue: async (ctx, input) => {
              const write = await new OutboundWriteRepository(db.db).insert(ctx, input, clock);
              if (write.created) dispatched.push(write.id);
              return write;
            },
          },
          queue: {
            send: (def, input) => {
              jobs.push({
                type: def.type,
                account: input.channelAccountId,
                payload: input.payload,
              });
              return Promise.resolve({ id: randomUUID(), created: true });
            },
          },
          reads: new OrderReads(db.db),
          audit: new AuditLog(db.db),
          notifier: new Notifier({ store: new NotificationRepository(db.db) }),
          now: () => clock,
        },
      });
    server = app(new VaultClient({ baseUrl: vaultServer.baseUrl, token: vaultServer.tokens.web }));
    deaf = app(new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x'.repeat(43) }));
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Amazon routes' });
      await new UserRepository(db.db).create(ctx, {
        id: W.admin,
        email: `${W.admin}@example.test`,
        name: 'Ada Admin',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: W.admin, role: 'admin' });
    });
    for (const key of ['a', 'b'] as const) {
      company[key] = await inW((ctx) =>
        new CompanyRepository(db.db).create(ctx, {
          legalName: `Routes ${key} Ltd`,
          tradingName: `Routes ${key}`,
          registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
        }),
      );
      account[key] = await inW((ctx) =>
        new ChannelAccountRepository(db.db).create(ctx, {
          companyId: company[key],
          provider: 'amazon',
          displayName: `Amazon ${key}`,
        }),
      );
      const amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
      const id = { channelAccountId: account[key], companyId: company[key] };
      const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
      await inW((ctx) => amazon.authorise(ctx, { ...id, sellingPartnerId }, clock));
      await inW((ctx) => amazon.confirm(ctx, account[key], clock, clock));
    }
    // A user who sees company A only.
    await root.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Pat Packer')`, [
      W.packer,
      `${W.packer}@example.test`,
    ]);
    await inW((ctx) =>
      new MembershipRepository(db.db).add(ctx, { userId: W.packer, role: 'member' }),
    );
    await root.query(
      `INSERT INTO app.membership_tabs (workspace_id, user_id, tab) VALUES ($1, $2, $3)`,
      [W.id, W.packer, 'customer-service'],
    );
    await root.query(
      `INSERT INTO app.membership_companies (workspace_id, user_id, company_id) VALUES ($1, $2, $3)`,
      [W.id, W.packer, company.a],
    );
    // Company A's own website.
    const site = await inW((ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: company.a,
        provider: 'website',
        displayName: 'Shop',
      }),
    );
    await root.query(
      `INSERT INTO app.website_connections
              (workspace_id, channel_account_id, company_id, base_url, inbound_key_hash,
               inbound_key_hint, keys_issued_at, created_at)
       VALUES ($1, $2, $3, 'https://www.shop.example.co.uk/omnibridge', $4, 'hint', now(), now())`,
      [W.id, site, company.a, Buffer.alloc(32)],
    );
  }, 300_000);

  beforeEach(async () => {
    clock = new Date();
    dispatched = [];
    jobs = [];
    await root.query('TRUNCATE app.amazon_messages, app.amazon_conversations CASCADE');
  });

  afterAll(async () => {
    await server.close();
    await deaf.close();
    await vaultServer.close();
    await db.destroy();
    await root.end();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[CS-6][TEN-3] the list has masked buyers, the time an answer is due and counts, and no word of a message', async () => {
    const first = await seed();
    const old = await seed({ hoursAgo: 30 });
    const other = await seed({ hoursAgo: 40, where: 'b' });
    const res = await call('GET', INBOX);
    expect(res.status).toBe(200);
    expect(
      (res.body.items as Conversation[]).map((c) => [c.id, c.buyer_masked, c.reply_due_at]),
    ).toEqual(
      [first, old, other].map((c) => [
        c.id,
        'p***4',
        new Date(c.at.getTime() + 24 * HOUR).toISOString(),
      ]),
    );
    expect(res.body.view_counts).toMatchObject({
      open: { total: 3 },
      unread: { total: 3 },
      done: { total: 0 },
    });
    expect(res.text.toLowerCase()).not.toContain('piimark');
    // A user of company A sees nothing of B's, and may not name its account.
    const own = await call('GET', INBOX, undefined, { as: W.packer });
    expect((own.body.items as Conversation[]).map((c) => c.id)).toEqual([first.id, old.id]);
    const filter = `${INBOX}?channel_account_id=${account.b}`;
    expect((await call('GET', filter, undefined, { as: W.packer })).status).toBe(404);
    // The vault is down: the list still opens, without the masks.
    const down = await call('GET', INBOX, undefined, { on: deaf });
    expect(down.status).toBe(200);
    expect((down.body.items as Conversation[])[0]?.buyer_masked).toBeNull();
  });

  it('[CS-6][DP-7] a thread shows its words and file names, and logs who opened it', async () => {
    const c = await seed();
    const res = await call('POST', `${INBOX}/${c.id}/view`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      conversation: { id: c.id, unread: 1, content: 'present' },
      subject: 'PIIMARK-Question',
      older_deleted: false,
    });
    const [message] = res.body.messages as Message[];
    expect(message).toMatchObject({
      from: 'buyer',
      text: 'PIIMARK-Where is it?',
      attachments: [
        { id: c.file, filename: 'PIIMARK-photo.txt', state: 'clean' },
        { id: c.bad, filename: 'PIIMARK-bad.exe', state: 'infected' },
      ],
      attachments_left_out: 1,
    });
    // The buyer's address is only ever shown masked.
    expect(res.text).not.toContain(BUYER);
    expect(await audits('amazon_conversation.viewed')).toContainEqual({
      entity_id: c.id,
      actor: W.admin,
    });
    const url = `${INBOX}/${c.id}/view`;
    expect((await call('POST', url, undefined, { on: deaf })).status).toBeGreaterThanOrEqual(500);
    const theirs = await seed({ where: 'b' });
    const hidden = `${INBOX}/${theirs.id}/view`;
    expect((await call('POST', hidden, undefined, { as: W.packer })).status).toBe(404);
  });

  it('[CS-6][DP-7] only a clean file is handed out, as a download, and each is logged', async () => {
    const c = await seed();
    const url = (id: string, conversation = c.id) =>
      `${INBOX}/${conversation}/attachments/${id}/download`;
    const res = await ask('POST', url(c.file));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('PIIMARK-file');
    expect(res.headers).toMatchObject({
      'content-disposition': 'attachment',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    expect(await audits('amazon_conversation.file_downloaded')).toEqual([
      { entity_id: c.id, actor: W.admin },
    ]);
    const bad = await call('POST', url(c.bad));
    expect([bad.status, bad.body.code]).toEqual([409, 'file_not_ready']);
    // Not by another conversation's address.
    const other = await seed();
    expect((await call('POST', url(c.file, other.id))).status).toBe(404);
  });

  it('[AT-28][CS-6][DP-5] a reply is kept once with its buyer’s relay address in the vault, and queued by reference', async () => {
    const c = await seed();
    const body = {
      client_ref: randomUUID(),
      text: 'PIIMARK-By Friday. See https://shop.example.co.uk/returns',
    };
    const res = await call('POST', `${INBOX}/${c.id}/replies`, body);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      from: 'seller',
      sent_by: 'Ada Admin',
      text: body.text,
      state: 'sending',
    });
    const again = await call('POST', `${INBOX}/${c.id}/replies`, body);
    expect(again.body).toEqual(res.body);
    const queued = await writes();
    expect(queued.map((w) => w.id)).toEqual(dispatched);
    expect(queued).toHaveLength(1);
    const { pii_ref } = queued[0]?.payload as { pii_ref: string };
    expect(queued[0]?.payload).toEqual({ conversation_id: c.id, pii_ref });
    const { fields } = await worker.readFull({
      workspaceId: W.id,
      piiRef: pii_ref,
      purpose: 'inbox',
    });
    expect(fields).toEqual({
      message_body: body.text,
      subject: 'PIIMARK-Question',
      buyer_address: BUYER,
    });
    expect(await noticeOpen(c.id)).toBe(false);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(lines.filter((l) => l.toLowerCase().includes('piimark'))).toEqual([]);
  });

  it('[CS-6] a reply with a link to elsewhere, to an account that is not connected, or to deleted words is refused', async () => {
    const [mine, theirs] = [await seed(), await seed({ where: 'b' })];
    const reply = (id: string, text: string) =>
      call('POST', `${INBOX}/${id}/replies`, { client_ref: randomUUID(), text });
    const before = (await writes()).length;
    const code = async (r: ReturnType<typeof reply>) => [(await r).status, (await r).body.code];
    expect(await code(reply(mine.id, 'See other-shop.com'))).toEqual([422, 'link_not_allowed']);
    // Company A's website is not company B's.
    expect(await code(reply(theirs.id, 'See shop.example.co.uk'))).toEqual([
      422,
      'link_not_allowed',
    ]);
    await connect('b', false);
    expect(await code(reply(theirs.id, 'Thanks'))).toEqual([409, 'conflict']);
    await connect('b', true);
    await inW((ctx) =>
      new DeletionLog(db.db).record(
        ctx,
        {
          id: randomUUID(),
          trigger: 'expiry',
          scopeType: 'expiry',
          scope: { type: 'expiry' },
          channelAccountId: null,
          startedAt: clock,
          finishedAt: clock,
        },
        [{ piiRef: mine.piiRef, channelAccountId: account.a }],
      ),
    );
    expect(await code(reply(mine.id, 'Thanks'))).toEqual([409, 'conflict']);
    const view = await call('POST', `${INBOX}/${mine.id}/view`);
    expect(view.body).toMatchObject({
      conversation: { content: 'deleted', buyer_masked: null, reply_due_at: null },
      subject: null,
      messages: [],
      older_deleted: false,
      delete_after: null,
    });
    expect(await writes()).toHaveLength(before);
  });

  it('[CS-6] read and done end the notice; open again waits for its answer as before', async () => {
    const c = await seed();
    const patch = (body: object, as = W.admin) => call('PATCH', `${INBOX}/${c.id}`, body, { as });
    expect((await patch({ done: true })).body).toMatchObject({ done: true, reply_due_at: null });
    expect(await noticeOpen(c.id)).toBe(false);
    expect((await patch({ done: false, read: true })).body).toMatchObject({
      done: false,
      unread: 0,
      reply_due_at: new Date(c.at.getTime() + 24 * HOUR).toISOString(),
    });
    expect((await patch({ read: false })).body).toMatchObject({ unread: 1 });
    expect(await writes().then((w) => w.filter((x) => dispatched.includes(x.id)))).toEqual([]);
  });

  it('[CS-6] an admin gets the account’s address once, and tests it', async () => {
    const url = `/connections/${account.a}/amazon-messages`;
    expect((await call('GET', url)).body).toEqual({
      state: 'off',
      inbound_address: null,
      approved_sender: 'amazon-msg@omnibridge.co.uk',
      last_received_at: null,
      test: null,
    });
    expect((await call('POST', `${url}/test`)).status).toBe(409);
    expect((await call('POST', url, undefined, { as: W.packer })).status).toBe(403);
    const made = await call('POST', url);
    expect(made.body).toMatchObject({ state: 'waiting' });
    expect(made.body.inbound_address).toMatch(/^amazon-msg\+[0-9a-f]{32}@omnibridge\.co\.uk$/);
    expect((await call('POST', url)).body).toEqual(made.body);
    expect(await audits('amazon_messages.started')).toEqual([
      { entity_id: account.a, actor: W.admin },
    ]);

    const test = await call('POST', `${url}/test`);
    expect(test.status).toBe(202);
    expect(test.body.test).toEqual({ state: 'sending', sent_at: clock.toISOString() });
    // A second click sends no second email.
    await call('POST', `${url}/test`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'amazon.message_test', account: account.a });
    // Not back after 10 minutes: it is lost.
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect((await call('GET', url)).body.test).toMatchObject({ state: 'failed' });
    const seen = await seed();
    expect((await call('GET', url)).body).toMatchObject({
      state: 'working',
      last_received_at: seen.at.toISOString(),
    });
    expect((await call('GET', `/connections/${randomUUID()}/amazon-messages`)).status).toBe(404);
  });
});
