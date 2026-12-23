import { randomBytes, randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmazonInboxRepository, type AmazonMessageInput } from './amazon-inbox.ts';
import { ChannelAccountRepository } from './channel-accounts.ts';
import { CompanyRepository } from './companies.ts';
import { DeletionLog } from './deletion.ts';
import { migrateMain } from './migrate.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { Tenancy } from './tenant.ts';
import { WorkspaceRepository } from './workspaces.ts';

const NOW = new Date('2026-12-22T09:00:00.000Z');
const DAY = 24;
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const newToken = () => randomBytes(16).toString('hex');
const newId = () => randomBytes(32).toString('hex');

/** T-1803 in db-main: whose an email is, and what stays of a conversation (CS-6). */
describe('the Amazon messages inbox in db-main (CS-6, TEN-1)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let worker: MainDbHandle;
  let app: MainDbHandle;
  let inbox: AmazonInboxRepository;

  const world = async () => {
    const workspaceId = randomUUID();
    const tenancy = new Tenancy(worker.db);
    const run = <T>(fn: (c: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId }, fn);
    await tenancy.run({ workspaceId, companyIds: [] }, (c) =>
      new WorkspaceRepository(worker.db).create(c, { name: 'Inbox test' }),
    );
    const companyId = await run((c) =>
      new CompanyRepository(worker.db).create(c, {
        legalName: 'One Ltd',
        tradingName: 'One',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
    const channelAccountId = await run((c) =>
      new ChannelAccountRepository(worker.db).create(c, {
        companyId,
        provider: 'amazon',
        displayName: 'Amazon One',
      }),
    );
    const account = { channelAccountId, companyId };
    const order = async (ref: string) => {
      const id = randomUUID();
      await root.query(
        `INSERT INTO app.orders
                (workspace_id, id, company_id, origin, provider, channel_account_id,
                 external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
                 tax_point_date, goods_pence, gross_pence, stock_moves, created_at, updated_at)
         VALUES ($1, $2, $3, 'amazon', 'amazon', $4, $5, $5, 'dispatched', 'Shipped', $6, $6,
                 '2026-12-22', 100, 100, true, $6, $6)`,
        [workspaceId, id, companyId, channelAccountId, ref, NOW],
      );
      return id;
    };
    const store = async (m: Partial<AmazonMessageInput> = {}) => {
      const input: AmazonMessageInput = {
        conversationId: randomUUID(),
        externalId: newId(),
        writtenAt: NOW,
        orderId: null,
        piiRef: randomUUID(),
        files: [],
        filesLeftOut: 0,
        ...m,
      };
      const stored = await run((c) => inbox.store(c, account, input, NOW));
      return { ...input, stored };
    };
    const row = async (id: string) =>
      (await root.query(`SELECT * FROM app.amazon_conversations WHERE id = $1`, [id]))
        .rows[0] as Record<string, unknown>;
    const forget = (piiRefs: string[]) =>
      run((c) =>
        new DeletionLog(worker.db).record(
          c,
          {
            id: randomUUID(),
            trigger: 'expiry',
            scopeType: 'expiry',
            scope: { type: 'expiry' },
            channelAccountId: null,
            startedAt: NOW,
            finishedAt: NOW,
          },
          piiRefs.map((piiRef) => ({ piiRef, channelAccountId })),
        ),
      );
    return { workspaceId, account, run, order, store, row, forget };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 3 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 1 });
    inbox = new AmazonInboxRepository(worker.db);
  });

  afterAll(async () => {
    await app.db.destroy();
    await worker.db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[CS-6][TEN-1] a token finds its own account only, the worker alone may ask, and it never changes', async () => {
    const [a, b] = [await world(), await world()];
    const token = newToken();
    expect(await a.run((c) => inbox.start(c, a.account, token, NOW))).toBe(token);
    expect(await a.run((c) => inbox.start(c, a.account, newToken(), NOW))).toBe(token);
    await b.run((c) => inbox.start(c, b.account, newToken(), NOW));
    expect(await inbox.address(token)).toEqual({ workspaceId: a.workspaceId, ...a.account });
    expect(await inbox.address(newToken())).toBeUndefined();
    expect(await inbox.address('')).toBeUndefined();
    await expect(new AmazonInboxRepository(app.db).address(token)).rejects.toThrow(/permission/);
    // Asked inside another workspace, it leaves that workspace as it was.
    const { rows } = await root
      .query<{ ws: string }>(
        `BEGIN; SELECT set_config('app.workspace_id', '${b.workspaceId}', true);
       SELECT * FROM app.amazon_message_address('${token}');
       SELECT current_setting('app.workspace_id') AS ws; COMMIT`,
      )
      .then((all) => (all as unknown as { rows: { ws: string }[] }[])[3] ?? { rows: [] });
    expect(rows[0]?.ws).toBe(b.workspaceId);
    await root.query(`UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1`, [
      a.account.channelAccountId,
    ]);
    expect(await inbox.address(token)).toBeUndefined();
  });

  it('[CS-6] one email is one message; a new one opens the conversation again and starts the 24 hours', async () => {
    const w = await world();
    await w.run((c) => inbox.start(c, w.account, newToken(), NOW));
    const first = await w.store({ writtenAt: ago(10) });
    expect(first.stored).toBe(true);
    expect((await w.store({ ...first, piiRef: randomUUID() })).stored).toBe(false);
    const { conversationId } = first;
    const file = {
      id: randomUUID(),
      contentType: 'image/png',
      sizeBytes: 9,
      state: 'clean' as const,
    };
    await w.store({ conversationId, writtenAt: ago(8), files: [file], filesLeftOut: 2 });
    expect(await w.row(conversationId)).toMatchObject({
      unread: '2',
      done: false,
      last_message_at: ago(8),
      waiting_since: ago(10),
    });
    // Late in, and older than the first: it is the one that waits longest.
    await w.store({ conversationId, writtenAt: ago(12) });
    expect(await w.row(conversationId)).toMatchObject({
      last_message_at: ago(8),
      waiting_since: ago(12),
    });
    await root.query(`UPDATE app.amazon_conversations SET done = true, unread = 0 WHERE id = $1`, [
      conversationId,
    ]);
    await w.store({ conversationId, writtenAt: ago(1) });
    expect(await w.row(conversationId)).toMatchObject({
      unread: '1',
      done: false,
      waiting_since: ago(1),
    });
    const { rows } = await root.query(
      `SELECT a.last_received_at, (SELECT count(*)::int FROM app.amazon_message_files f
                                    WHERE f.workspace_id = a.workspace_id) AS files
         FROM app.amazon_message_accounts a WHERE a.workspace_id = $1`,
      [w.workspaceId],
    );
    expect(rows).toEqual([{ last_received_at: ago(1), files: 1 }]);
  });

  it('[CS-6] two readers of one email at once store it once', async () => {
    const w = await world();
    const email = { externalId: newId() };
    const both = await Promise.all([w.store(email), w.store(email)]);
    expect(both.map((r) => r.stored).sort()).toEqual([false, true]);
  });

  it('[CS-6] a message goes to the conversation of its order, else one about none, else a new one', async () => {
    const w = await world();
    const [one, two, three] = [
      await w.order('202-1111111-1111111'),
      await w.order('202-2222222-2222222'),
      await w.order('202-3333333-3333333'),
    ];
    const about = await w.store({ orderId: one, writtenAt: ago(30) });
    const other = await w.store({ orderId: two, writtenAt: ago(20) });
    const none = await w.store({ writtenAt: ago(25) });
    const all = [about, other, none].map((m) => m.conversationId);
    const pick = (orderId: string | null, from = all) =>
      w.run((c) => inbox.pick(c, w.account.channelAccountId, from, orderId));
    expect(await pick(one)).toBe(about.conversationId);
    expect(await pick(three)).toBe(none.conversationId);
    expect(await pick(null)).toBe(other.conversationId);
    expect(await pick(three, all.slice(0, 2))).toBeUndefined();
    expect(await pick(null, [])).toBeUndefined();
    // Taking the order's first message gives it that order, for good.
    await w.store({ conversationId: none.conversationId, orderId: three });
    expect(await w.row(none.conversationId)).toMatchObject({ order_id: three });
    expect(await pick(three)).toBe(none.conversationId);
    // Another account's conversation is never one to choose from.
    const elsewhere = await world();
    expect(
      await elsewhere.run((c) => inbox.pick(c, elsewhere.account.channelAccountId, all, null)),
    ).toBeUndefined();
  });

  it('[CS-6][TEN-2] which of the orders an email names are the account’s own', async () => {
    const [w, other] = [await world(), await world()];
    const id = await w.order('202-1111111-1111111');
    await other.order('202-2222222-2222222');
    const { externalId } = await w.store();
    const look = (email: string, refs: string[]) =>
      w.run((c) => inbox.look(c, w.account.channelAccountId, email, refs));
    expect(await look(externalId, ['202-1111111-1111111', '202-2222222-2222222'])).toEqual({
      known: true,
      orders: new Map([['202-1111111-1111111', id]]),
    });
    expect(await look(newId(), [])).toEqual({ known: false, orders: new Map() });
  });

  it('[CS-6][DP-5] text goes 30 days after the last message, never later than 90 after it was written', async () => {
    const w = await world();
    const old = await w.store({ writtenAt: ago(80 * DAY) });
    const { conversationId } = old;
    const recent = await w.store({ conversationId, writtenAt: ago(1) });
    const groups = await w.run((c) => inbox.activity(c, conversationId));
    expect(groups).toEqual([
      {
        piiRefs: [old.piiRef],
        deleteAfter: new Date('2027-01-01T00:00:00.000Z'),
      },
      { piiRefs: [recent.piiRef], deleteAfter: new Date('2027-01-21T08:00:00.000Z') },
    ]);
    expect(await w.run((c) => inbox.activity(c, randomUUID()))).toEqual([]);
  });

  it('[CS-6][DEL-1] a message goes with its text and files; the conversation says older ones went', async () => {
    const w = await world();
    const file = {
      id: randomUUID(),
      contentType: 'image/png',
      sizeBytes: 9,
      state: 'clean' as const,
    };
    const old = await w.store({ writtenAt: ago(50), files: [file] });
    const { conversationId } = old;
    const newer = await w.store({ conversationId, writtenAt: ago(1) });
    expect(await w.row(conversationId)).toMatchObject({ older_deleted: false });
    await w.forget([old.piiRef]);
    expect(await w.row(conversationId)).toMatchObject({ older_deleted: true, unread: '2' });
    const { rows } = await root.query(
      `SELECT m.pii_ref, (SELECT count(*)::int FROM app.amazon_message_files f
                           WHERE f.workspace_id = m.workspace_id) AS files
         FROM app.amazon_messages m WHERE m.workspace_id = $1`,
      [w.workspaceId],
    );
    expect(rows).toEqual([{ pii_ref: newer.piiRef, files: 0 }]);
    await w.forget([newer.piiRef]);
    expect(await w.row(conversationId)).toMatchObject({
      older_deleted: false,
      unread: '0',
      waiting_since: null,
      last_message_at: ago(1),
    });
    // Its words have gone: a later message starts a conversation of its own.
    expect(
      await w.run((c) => inbox.pick(c, w.account.channelAccountId, [conversationId], null)),
    ).toBeUndefined();
  });

  it('[CS-6] the mailbox’s last read moves forward only', async () => {
    await inbox.mailboxRead(ago(1));
    await inbox.mailboxRead(ago(5));
    const { rows } = await root.query('SELECT app.amazon_mailbox_read_at() AS at');
    expect(rows).toEqual([{ at: ago(1) }]);
  });
});
