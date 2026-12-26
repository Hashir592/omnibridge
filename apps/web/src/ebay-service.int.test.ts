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
  EbayFeedbackRepository,
  EbayInboxRepository,
  EbayStandardsRepository,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  OrderReads,
  OutboundWriteRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type EbayFeedbackInput,
  type EbayStandardsReading,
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
describe('eBay messages, feedback and health routes (CS-1 to CS-3, HLT-2 to HLT-5, DP-5)', () => {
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
  const journalled: { provider: string; feedbackId: string }[] = [];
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
      url: url.startsWith('/account-health') ? `/api${url}` : `/api/customer-service${url}`,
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
          feedback: new EbayFeedbackRepository(db.db),
          standards: new EbayStandardsRepository(db.db),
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
          feedbackCleared: (_ctx, cleared) => {
            journalled.push(cleared);
            return Promise.resolve();
          },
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
    await root.query(
      `TRUNCATE app.ebay_messages, app.ebay_conversations, app.ebay_feedback,
                app.ebay_standards_snapshots, app.ebay_accounts CASCADE`,
    );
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

  /** A feedback as the worker stores one: the buyer's name in the vault, the rest in db-main. */
  const left = async (over: Partial<EbayFeedbackInput> = {}, where: 'a' | 'b' = 'a') => {
    const id = randomUUID();
    const leftAt = over.leftAt ?? new Date(NOW.getTime() - DAY_MS);
    const { pii_ref } = await worker.ingest({
      workspace_id: W.id,
      kind: 'ebay_feedback',
      channel_account_id: account[where],
      subject_type: 'feedback',
      subject_id: id,
      placed_at: leftAt.toISOString(),
      fields: { buyer_username: 'PIIMARK-buyer-7' },
    });
    await inW((ctx) =>
      new EbayFeedbackRepository(db.db).store(
        ctx,
        { channelAccountId: account[where], companyId: company[where] },
        [
          {
            id,
            externalId: String(Math.floor(Math.random() * 1e12)),
            rating: 'negative',
            comment: 'It broke',
            leftAt,
            itemId: null,
            itemTitle: 'Mock mug',
            piiRef: pii_ref,
            reply: null,
            ...over,
          },
        ],
        NOW,
      ),
    );
    return id;
  };

  it('[CS-3][DP-8] feedback is listed newest first by rating, with masked buyers, for 12 months', async () => {
    const bad = await left();
    const good = await left({ rating: 'positive', leftAt: new Date(NOW.getTime() - 2 * DAY_MS) });
    await left({ leftAt: new Date(NOW.getTime() - 366 * DAY_MS) });
    const answered = await left({
      reply: 'Thank you',
      leftAt: new Date(NOW.getTime() - 3 * DAY_MS),
    });
    const back = await left({ rating: 'withdrawn', leftAt: new Date(NOW.getTime() - 4 * DAY_MS) });
    const res = await call('GET', '/ebay/feedback');
    expect(res.status).toBe(200);
    const items = res.body.items as Record<string, unknown>[];
    expect(items.map((f) => [f.id, f.buyer_masked, f.can_reply])).toEqual([
      [bad, 'P***7', true],
      [good, 'P***7', true],
      [answered, 'P***7', false],
      [back, 'P***7', false],
    ]);
    // Written on eBay: nobody here is named as its author.
    expect(items[2]?.reply).toEqual({ text: 'Thank you', by: null, at: null, state: 'sent' });
    expect(res.text).not.toContain('PIIMARK');
    const some = await call('GET', '/ebay/feedback?rating=positive');
    expect((some.body.items as { id: string }[]).map((f) => f.id)).toEqual([good]);
    const down = await call('GET', '/ebay/feedback', undefined, { on: deaf });
    expect((down.body.items as { buyer_masked: unknown }[]).map((f) => f.buyer_masked)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('[CS-3] a feedback takes one public reply; a second is a conflict until the first failed', async () => {
    const id = await left();
    const before = (await writes('ebay.feedback_reply')).length;
    const res = await call('POST', `/ebay/feedback/${id}/reply`, { text: 'Sorry about that' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      id,
      can_reply: false,
      reply: { text: 'Sorry about that', by: 'Ada Admin', state: 'sending' },
    });
    const queued = (await writes('ebay.feedback_reply')).slice(before);
    expect(queued.map((q) => q.id)).toEqual(dispatched);
    expect(Object.keys(queued[0]?.payload ?? {})).toEqual(['external_id']);
    expect((await call('POST', `/ebay/feedback/${id}/reply`, { text: 'Again' })).status).toBe(409);

    await root.query(`UPDATE app.ebay_feedback SET reply_state = 'failed' WHERE id = $1`, [id]);
    const again = await call('POST', `/ebay/feedback/${id}/reply`, { text: 'Again' });
    expect(again.status).toBe(202);
    expect((await writes('ebay.feedback_reply')).length).toBe(before + 2);
    const long = await call('POST', `/ebay/feedback/${id}/reply`, { text: 'x'.repeat(501) });
    expect(long.status).toBe(400);
    const back = await left({ rating: 'withdrawn' });
    expect((await call('POST', `/ebay/feedback/${back}/reply`, { text: 'Hi' })).status).toBe(409);
  });

  it('[CS-3][DP-8] a public reply with an email address or a phone number is refused in plain words', async () => {
    const id = await left();
    const before = (await writes('ebay.feedback_reply')).length;
    for (const text of ['Write to help@example.test', 'Ring 07700.900.123', 'Ring 07700 900123']) {
      const res = await call('POST', `/ebay/feedback/${id}/reply`, { text });
      expect({ text, status: res.status, code: res.body.code }).toEqual({
        text,
        status: 422,
        code: 'validation_failed',
      });
      expect(res.body.detail).toMatch(/public.*email address.*phone number/i);
    }
    expect((await writes('ebay.feedback_reply')).length).toBe(before);
    // Nothing was taken: the same feedback still accepts one, sent as it was typed.
    const fine = 'Sorry. £10.50 is on its way';
    const res = await call('POST', `/ebay/feedback/${id}/reply`, { text: fine });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ reply: { text: fine, state: 'sending' } });
  });

  it('[CS-3] the server refuses a reply to a removed comment, and accepts one to a rating without words', async () => {
    const [removed, silent] = [await left(), await left({ comment: null })];
    const ref = await root.query<{ pii_ref: string }>(
      'SELECT pii_ref FROM app.ebay_feedback WHERE id = $1',
      [removed],
    );
    await inW((ctx) =>
      new DeletionLog(db.db).record(
        ctx,
        {
          id: randomUUID(),
          trigger: 'ebay_account_deletion',
          scopeType: 'refs',
          scope: {},
          channelAccountId: null,
          startedAt: NOW,
          finishedAt: NOW,
        },
        [{ piiRef: ref.rows[0]?.pii_ref ?? '', channelAccountId: account.a }],
      ),
    );
    const items = (await call('GET', '/ebay/feedback')).body.items as Record<string, unknown>[];
    const seen = new Map(items.map((f) => [f.id, f]));
    expect(seen.get(removed)).toMatchObject({
      rating: 'negative',
      comment: null,
      comment_removed: true,
      reply: null,
      can_reply: false,
    });
    expect(seen.get(silent)).toMatchObject({
      comment: null,
      comment_removed: false,
      can_reply: true,
    });

    const before = (await writes('ebay.feedback_reply')).length;
    const refused = await call('POST', `/ebay/feedback/${removed}/reply`, { text: 'Sorry' });
    expect(refused.status).toBe(409);
    expect((await writes('ebay.feedback_reply')).length).toBe(before);
    const taken = await call('POST', `/ebay/feedback/${silent}/reply`, { text: 'Thank you' });
    expect(taken.status).toBe(202);
    expect(taken.body).toMatchObject({ comment_removed: false, can_reply: false });
    expect((await writes('ebay.feedback_reply')).length).toBe(before + 1);
  });

  it('[DEL-4][CS-3] an admin deletes the words of one feedback: gone for good, the rating stays, and a later read brings nothing back', async () => {
    const WORD = 'Zebrafinch';
    const externalId = '990000000001';
    const id = await left({ externalId, comment: `${WORD} never came` });
    const other = await left({ comment: `${WORD} is somebody else’s` });
    const url = `/ebay/feedback/${id}/clear-text`;
    // A reply that waits to be sent names the buyer too: it goes with its write.
    const reply = await call('POST', `/ebay/feedback/${id}/reply`, { text: `Sorry, ${WORD}` });
    expect(reply.status).toBe(202);
    // Only an admin, though the packer sees this company's feedback.
    expect((await call('POST', url, undefined, { as: W.packer })).status).toBe(403);
    expect((await call('GET', '/ebay/feedback')).text).toContain(`${WORD} never came`);

    const done = await call('POST', url);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      id,
      rating: 'negative',
      comment: null,
      comment_removed: true,
      reply: null,
      can_reply: false,
    });
    const kept = async () =>
      (
        await root.query<{ row: string; state: string | null }>(
          `SELECT f::text AS row, (SELECT string_agg(w.state, ',') FROM app.outbound_writes w
                                    WHERE w.operation = 'ebay.feedback_reply' AND w.payload->>'external_id' = f.external_id) AS state
             FROM app.ebay_feedback f WHERE f.id = $1`,
          [id],
        )
      ).rows[0];
    expect(await kept()).toMatchObject({ state: 'cancelled' });
    expect((await kept())?.row).not.toContain(WORD);

    // eBay still shows it: the next read has the words, and ours, and they stay out.
    await left({ externalId, comment: `${WORD} never came`, reply: `Sorry, ${WORD}` });
    expect((await kept())?.row).not.toContain(WORD);
    const list = (await call('GET', '/ebay/feedback')).body.items as Record<string, unknown>[];
    expect(list.find((f) => f.id === id)).toMatchObject({ rating: 'negative', comment: null });
    expect(list.find((f) => f.id === other)).toMatchObject({
      comment: `${WORD} is somebody else’s`,
    });

    // Sent again it changes nothing, and it is in the audit once, without the words.
    expect((await call('POST', url)).body).toMatchObject({ id, comment_removed: true });
    const { rows } = await root.query<{ row: string }>(
      `SELECT e::text AS row FROM app.audit_events e
        WHERE e.action = 'feedback.text_cleared' AND e.entity_id = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.row).toContain(W.admin);
    expect(rows[0]?.row).not.toContain(WORD);
    // The off-site journal learns it once, by its ID, so a restore clears it again.
    expect(journalled).toEqual([{ provider: 'ebay', feedbackId: id }]);

    // A rating without words has nothing to delete, and is not marked; an unknown one is a 404.
    const silent = await left({ comment: null });
    expect((await call('POST', `/ebay/feedback/${silent}/clear-text`)).body).toMatchObject({
      comment_removed: false,
      can_reply: true,
    });
    expect((await call('POST', `/ebay/feedback/${randomUUID()}/clear-text`)).status).toBe(404);
  });

  it('[CS-3][HLT-2][USR-3] a user sees the feedback, counts and health of their own companies only', async () => {
    const mine = await left();
    const theirs = await left({}, 'b');
    await root.query(
      `INSERT INTO app.membership_tabs (workspace_id, user_id, tab) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [W.id, W.packer, 'account-health'],
    );
    const as = { as: W.packer };
    const list = await call('GET', '/ebay/feedback', undefined, as);
    expect((list.body.items as { id: string }[]).map((f) => f.id)).toEqual([mine]);
    for (const url of [
      `/ebay/feedback?channel_account_id=${account.b}`,
      `/ebay/feedback/counts?company_id=${company.b}`,
      `/account-health/ebay?company_id=${company.b}`,
    ]) {
      expect((await call('GET', url, undefined, as)).status).toBe(404);
    }
    const reply = await call('POST', `/ebay/feedback/${theirs}/reply`, { text: 'Hi' }, as);
    expect(reply.status).toBe(404);
    for (const url of ['/ebay/feedback/counts', '/account-health/ebay']) {
      const { accounts } = (await call('GET', url, undefined, as)).body as {
        accounts: { channel_account_id: string }[];
      };
      expect(accounts.map((a) => a.channel_account_id)).toEqual([account.a]);
    }
  });

  it('[HLT-2][HLT-3][HLT-4][HLT-5][AT-22] the health cards hold eBay’s own figures and their age, and nothing of Amazon', async () => {
    await inW((ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: company.a,
        provider: 'amazon',
        displayName: 'Amazon UK',
      }),
    );
    const figure = {
      value: 0.31,
      count: 4,
      of: 1290,
      level: 'top_rated' as const,
      from: '2025-12-01',
      to: '2026-11-30',
    };
    const reading: EbayStandardsReading = {
      level: 'above_standard',
      evaluatedAt: new Date('2026-12-20T08:00:00.000Z'),
      month: '2026-12',
      metrics: {
        transaction_defect_rate: figure,
        cases_without_resolution: { ...figure, value: null, from: null },
        late_delivery_rate: figure,
      },
    };
    const where = { channelAccountId: account.a, companyId: company.a };
    const standards = new EbayStandardsRepository(db.db);
    const failedAt = new Date(NOW.getTime() + 60_000);
    await inW(async (ctx) => {
      await standards.store(
        ctx,
        where,
        { current: reading, projected: { ...reading, month: '2027-01' } },
        { day: '2026-12-22', now: NOW, parserVersion: 1 },
      );
      await standards.failed(ctx, where, failedAt);
    });
    const res = await call('GET', '/account-health/ebay');
    expect(res.status).toBe(200);
    const { accounts } = res.body as { accounts: Record<string, unknown>[] };
    expect(accounts.map((a) => a.channel_account_id).sort()).toEqual([account.a, account.b].sort());
    const { from, to, ...shown } = figure;
    expect(accounts.find((a) => a.channel_account_id === account.a)).toMatchObject({
      current: {
        level: 'above_standard',
        metrics: [
          { key: 'transaction_defect_rate', ...shown, period: { from, to } },
          { key: 'cases_without_resolution', value: null, period: null },
          { key: 'late_delivery_rate', ...shown },
        ],
      },
      next_evaluation: '2027-01-20',
      updated_at: NOW.toISOString(),
      read_failed_at: failedAt.toISOString(),
    });
    // Not read yet: no figures, and never a zero.
    expect(accounts.find((a) => a.channel_account_id === account.b)).toMatchObject({
      current: null,
      projected: null,
      next_evaluation: null,
      updated_at: null,
    });
    expect(res.text).not.toMatch(/amazon|order_defect|late_shipment|valid_tracking/i);
    // Neither card holds a score of our own (HLT-2).
    expect(res.text).not.toMatch(/score/i);
  });
});
