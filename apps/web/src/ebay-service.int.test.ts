import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notifier, type TenantContext } from '@omnibridge/core';
import {
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  DeletionLog,
  EbayInboxRepository,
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
const DAY_MS = 86_400_000;

interface Conversation {
  id: string;
  buyer_masked: string | null;
  unread: number;
  archived: boolean;
  content: string;
}
interface Message {
  id: string;
  from: string;
  sent_by: string | null;
  text: string;
  state: string;
}

/** T-1502 on real PostgreSQL and a real vault: the messages inbox as S2's screens call it. */
describe('eBay messages routes (CS-1, CS-2, DP-5)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let vaultServer: TestVault;
  let worker: VaultClient;
  let inbox: EbayInboxRepository;
  let server: ReturnType<typeof buildWebApp>;
  let deaf: ReturnType<typeof buildWebApp>;
  let dispatched: string[] = [];
  const W = { id: randomUUID(), admin: randomUUID(), packer: randomUUID() };
  const company = { a: '', b: '' };
  const account = { a: '', b: '' };
  const NOW = new Date();
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const call = async (
    method: 'GET' | 'PUT' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
    { as = W.admin, on = server }: { as?: string; on?: typeof server } = {},
  ) => {
    const res = await on.inject({
      method,
      url: `/api/customer-service${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W.id, userId: as, sessionId: `s-${as}` }),
        origin: APP,
      },
      ...(payload === undefined ? {} : { payload }),
    });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>(), text: res.body };
  };

  /** A conversation as the worker stores one: text in the vault, the rest in db-main. */
  const seed = async (
    over: { at?: Date; unread?: number; archived?: boolean; where?: 'a' | 'b' } = {},
  ) => {
    const where = over.where ?? 'a';
    const id = randomUUID();
    const at = over.at ?? new Date(NOW.getTime() - 3_600_000);
    const message = async (sender: 'buyer' | 'seller', text: string, writtenAt: Date) => ({
      externalId: randomUUID(),
      sender,
      writtenAt,
      attachments: 0,
      piiRef: (
        await worker.ingest({
          workspace_id: W.id,
          kind: 'ebay_message',
          channel_account_id: account[where],
          subject_type: 'conversation',
          subject_id: id,
          placed_at: writtenAt.toISOString(),
          fields: {
            message_body: text,
            [sender === 'buyer' ? 'sender_username' : 'buyer_username']: 'PIIMARK-buyer-7',
          },
        })
      ).pii_ref,
    });
    const messages = [
      await message('seller', 'PIIMARK-It left today', new Date(at.getTime() - 60_000)),
      await message('buyer', 'PIIMARK-Where is it?', at),
    ];
    await inW((ctx) =>
      inbox.store(
        ctx,
        { channelAccountId: account[where], companyId: company[where] },
        {
          id,
          externalId: `CV-${id}`,
          itemId: '110000000201',
          unread: over.unread ?? 1,
          archived: over.archived ?? false,
          lastMessageAt: at,
          lastMessageFrom: 'buyer',
          olderOnEbay: false,
        },
        messages,
        NOW,
      ),
    );
    return { id, refs: messages.map((m) => m.piiRef) };
  };
  const writes = async (operation: string) =>
    (
      await root.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM app.outbound_writes WHERE operation = $1 ORDER BY created_at, id`,
        [operation],
      )
    ).rows;
  const audits = async (action: string) =>
    (
      await root.query<{ entity_id: string; actor: string }>(
        `SELECT entity_id, user_id AS actor FROM app.audit_events WHERE action = $1`,
        [action],
      )
    ).rows;

  beforeAll(async () => {
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    root = new pg.Pool({ connectionString: main.container.getConnectionUri(), max: 1 });
    vaultServer = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
    });
    worker = new VaultClient({ baseUrl: vaultServer.baseUrl, token: vaultServer.tokens.worker });
    db = createMainDb({ ...main.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    inbox = new EbayInboxRepository(db.db);
    const app = (vault: VaultClient) =>
      buildWebApp({
        logger,
        version: '0',
        checks,
        tenancy,
        ...stubAuth(),
        ebayService: {
          inbox,
          vault,
          outbound: {
            enqueue: async (ctx, input) => {
              const write = await new OutboundWriteRepository(db.db).insert(ctx, input, NOW);
              if (write.created) dispatched.push(write.id);
              return write;
            },
          },
          reads: new OrderReads(db.db),
          audit: new AuditLog(db.db),
          notifier: new Notifier({ store: new NotificationRepository(db.db) }),
        },
      });
    server = app(new VaultClient({ baseUrl: vaultServer.baseUrl, token: vaultServer.tokens.web }));
    deaf = app(new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x'.repeat(43) }));
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'eBay routes' });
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
          provider: 'ebay',
          displayName: `eBay ${key}`,
        }),
      );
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
  }, 300_000);

  beforeEach(async () => {
    dispatched = [];
    await root.query('TRUNCATE app.ebay_messages, app.ebay_conversations CASCADE');
  });

  afterAll(async () => {
    await server.close();
    await deaf.close();
    await vaultServer.close();
    await db.destroy();
    await root.end();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[CS-1][CS-2] the list has masked buyers and counts per view, and never a word of a message', async () => {
    const first = await seed();
    const read = await seed({ unread: 0, at: new Date(NOW.getTime() - 7_200_000) });
    await seed({ archived: true });
    const res = await call('GET', '/ebay/conversations');
    expect(res.status).toBe(200);
    const items = res.body.items as Conversation[];
    expect(items.map((c) => [c.id, c.buyer_masked, c.content])).toEqual([
      [first.id, 'P***7', 'present'],
      [read.id, 'P***7', 'present'],
    ]);
    expect(res.body.view_counts).toMatchObject({
      open: { total: 2 },
      unread: { total: 1 },
      archived: { total: 1 },
    });
    expect(res.text).not.toContain('PIIMARK');
    expect((await call('GET', '/ebay/conversations?view=archived')).body.items).toHaveLength(1);
    // The vault is down: the list still opens, without the masks.
    const down = await call('GET', '/ebay/conversations', undefined, { on: deaf });
    expect(down.status).toBe(200);
    expect((down.body.items as Conversation[]).map((c) => c.buyer_masked)).toEqual([null, null]);
  });

  it('[CS-1][DP-7] a thread shows its text and logs who opened it, in both places', async () => {
    const { id } = await seed();
    const res = await call('POST', `/ebay/conversations/${id}/view`);
    expect(res.status).toBe(200);
    expect((res.body.messages as Message[]).map((m) => [m.from, m.text])).toEqual([
      ['seller', 'PIIMARK-It left today'],
      ['buyer', 'PIIMARK-Where is it?'],
    ]);
    expect(res.body).toMatchObject({ conversation: { id, unread: 1 }, older_on_ebay: false });
    expect(await audits('ebay_conversation.viewed')).toContainEqual({
      entity_id: id,
      actor: W.admin,
    });
    // No text without the vault: an error, never an empty thread that looks deleted.
    const down = await call('POST', `/ebay/conversations/${id}/view`, undefined, { on: deaf });
    expect(down.status).toBeGreaterThanOrEqual(500);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(lines.filter((l) => l.includes('PIIMARK'))).toEqual([]);
  });

  it('[CS-1] a reply is kept once, its text in the vault with the buyer’s name, and queued', async () => {
    const { id } = await seed();
    const body = { client_ref: randomUUID(), text: 'PIIMARK-By Friday' };
    const before = (await writes('ebay.message_reply')).length;
    const res = await call('POST', `/ebay/conversations/${id}/replies`, body);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      from: 'seller',
      sent_by: 'Ada Admin',
      text: 'PIIMARK-By Friday',
      state: 'sending',
    });
    const again = await call('POST', `/ebay/conversations/${id}/replies`, body);
    expect(again.status).toBe(202);
    expect(again.body).toEqual(res.body);
    const queued = (await writes('ebay.message_reply')).slice(before);
    expect(queued).toHaveLength(1);
    expect(dispatched).toEqual([queued[0]?.id]);
    expect(queued[0]?.payload).toMatchObject({ conversation_id: id, external_id: `CV-${id}` });
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    // DP-5: when eBay deletes this buyer, the reply is found by the name as well.
    const full = await worker.readFull({
      workspaceId: W.id,
      piiRef: String(queued[0]?.payload.pii_ref),
      purpose: 'inbox',
    });
    expect(full.fields).toEqual({
      message_body: 'PIIMARK-By Friday',
      buyer_username: 'PIIMARK-buyer-7',
    });
    const thread = await call('POST', `/ebay/conversations/${id}/view`);
    expect((thread.body.messages as Message[]).at(-1)).toMatchObject({ state: 'sending' });
  });

  it('[CS-2] deleted content takes no reply, and its row says so', async () => {
    const { id, refs } = await seed({ at: new Date(NOW.getTime() - 31 * DAY_MS) });
    const runId = randomUUID();
    const deletion = new VaultClient({
      baseUrl: vaultServer.baseUrl,
      token: vaultServer.tokens.deletion,
    });
    await deletion.delete({
      workspace_id: W.id,
      run_id: runId,
      trigger: 'erasure',
      scope: { type: 'refs', pii_refs: refs },
    });
    // The vault has deleted it and db-main has not heard yet: nothing left to show.
    const between = await call('POST', `/ebay/conversations/${id}/view`);
    expect(between.body).toMatchObject({
      conversation: { content: 'deleted', buyer_masked: null },
      messages: [],
      delete_after: null,
    });
    await inW((ctx) =>
      new DeletionLog(db.db).record(
        ctx,
        {
          id: runId,
          trigger: 'erasure',
          scopeType: 'refs',
          scope: { type: 'refs', pii_refs: refs },
          channelAccountId: null,
          startedAt: NOW,
          finishedAt: NOW,
        },
        refs.map((piiRef) => ({ piiRef, channelAccountId: account.a })),
      ),
    );
    const res = await call('POST', `/ebay/conversations/${id}/replies`, {
      client_ref: randomUUID(),
      text: 'Too late',
    });
    expect(res.status).toBe(409);
    const list = await call('GET', '/ebay/conversations');
    expect(list.body.items).toMatchObject([{ id, content: 'deleted', buyer_masked: null }]);
  });

  it('[CS-1] read and archived change at once, go to eBay as one write each, and end the notice', async () => {
    const { id } = await seed();
    await inW((ctx) =>
      new Notifier({ store: new NotificationRepository(db.db) }).raise(ctx, {
        type: 'cs.ebay_message',
        record: { kind: 'ebay_conversation', id },
        companyId: company.a,
        channelAccountId: account.a,
      }),
    );
    const before = (await writes('ebay.conversation_update')).length;
    const res = await call('PATCH', `/ebay/conversations/${id}`, { read: true, archived: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, unread: 0, archived: true, buyer_masked: 'P***7' });
    // The same again changes nothing, so eBay is not told twice.
    await call('PATCH', `/ebay/conversations/${id}`, { read: true });
    const sent = (await writes('ebay.conversation_update')).slice(before);
    expect(sent.map((w) => [w.payload.change, w.payload.value]).sort()).toEqual([
      ['archived', true],
      ['read', true],
    ]);
    const { rows } = await root.query<{ open: boolean }>(
      `SELECT resolved_at IS NULL AS open FROM app.notifications WHERE record_id = $1`,
      [id],
    );
    expect(rows).toEqual([{ open: false }]);
  });

  it('[CS-1][PERM-3] a user of one company neither sees nor touches the other’s conversations', async () => {
    const mine = await seed();
    const other = await seed({ where: 'b' });
    const as = W.packer;
    const list = await call('GET', '/ebay/conversations', undefined, { as });
    expect((list.body.items as Conversation[]).map((c) => c.id)).toEqual([mine.id]);
    expect(list.body.view_counts).toMatchObject({ open: { total: 1 } });
    const statuses = [
      await call('GET', `/ebay/conversations?channel_account_id=${account.b}`, undefined, { as }),
      await call('GET', `/ebay/conversations?company_id=${company.b}`, undefined, { as }),
      await call('POST', `/ebay/conversations/${other.id}/view`, undefined, { as }),
      await call('PATCH', `/ebay/conversations/${other.id}`, { read: true }, { as }),
      await call(
        'POST',
        `/ebay/conversations/${other.id}/replies`,
        { client_ref: randomUUID(), text: 'Hello' },
        { as },
      ),
    ].map((r) => r.status);
    expect(statuses).toEqual([404, 404, 404, 404, 404]);
  });

  it('[CS-1][AUD-4] an admin keeps the saved replies, audited by number; a user only reads them', async () => {
    const templates = [
      { id: randomUUID(), name: 'Posted', text: 'It was posted today.' },
      { id: randomUUID(), name: 'Thanks', text: 'Thank you for your order.' },
    ];
    expect((await call('PUT', '/reply-templates', { templates })).status).toBe(200);
    const as = W.packer;
    expect((await call('GET', '/reply-templates', undefined, { as })).body).toEqual({ templates });
    expect((await call('PUT', '/reply-templates', { templates: [] }, { as })).status).toBe(403);
    expect(await audits('reply_templates.changed')).toEqual([{ entity_id: W.id, actor: W.admin }]);
  });
});
