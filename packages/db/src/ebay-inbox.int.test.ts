import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelAccountRepository } from './channel-accounts.ts';
import { CompanyRepository } from './companies.ts';
import { DeletionLog } from './deletion.ts';
import { EbayInboxRepository, type EbayConversationInput } from './ebay-inbox.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { Tenancy } from './tenant.ts';
import { MembershipRepository, UserRepository } from './users.ts';
import { WorkspaceRepository } from './workspaces.ts';

const NOW = new Date('2026-12-22T09:00:00.000Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const PAGE = { offset: 0, limit: 50 };
const CAP = 10_001;

/** T-1502 in db-main: what stays of eBay's conversations, and what goes with their text. */
describe('the eBay inbox in db-main (CS-1, CS-2, TEN-1)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let worker: MainDbHandle;
  let app: MainDbHandle;
  let work: EbayInboxRepository;
  let web: EbayInboxRepository;

  /** A workspace with one eBay account in each of two companies, and a user. */
  const world = async () => {
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const tenancy = new Tenancy(worker.db);
    const run = <T>(fn: (c: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId }, fn);
    await tenancy.run({ workspaceId, companyIds: [] }, (c) =>
      new WorkspaceRepository(worker.db).create(c, { name: 'Inbox test' }),
    );
    await new Tenancy(app.db).run({ workspaceId, companyIds: [], userId }, async (c) => {
      await new UserRepository(app.db).create(c, {
        id: userId,
        email: `${userId}@example.test`,
        name: 'Sam Packer',
      });
      await new MembershipRepository(app.db).add(c, { userId, role: 'admin' });
    });
    const accounts = [];
    for (const name of ['One', 'Two']) {
      const companyId = await run((c) =>
        new CompanyRepository(worker.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
        }),
      );
      const channelAccountId = await run((c) =>
        new ChannelAccountRepository(worker.db).create(c, {
          companyId,
          provider: 'ebay',
          displayName: `eBay ${name}`,
        }),
      );
      accounts.push({ channelAccountId, companyId });
    }
    const [one, two] = accounts;
    if (one === undefined || two === undefined) throw new Error('no accounts');
    const asUser = <T>(companyIds: string[], fn: (c: TenantContext) => Promise<T>) =>
      new Tenancy(app.db).run({ workspaceId, companyIds, userId }, fn);
    /** Stores a conversation with these messages, oldest first: `b1` is the buyer's, `s2` ours. */
    const store = (
      account: typeof one,
      externalId: string,
      messages: readonly [id: string, at: Date][],
      more: Partial<EbayConversationInput> = {},
    ) => {
      const last = messages.at(-1);
      return run((c) =>
        work.store(
          c,
          account,
          {
            externalId,
            itemId: null,
            unread: 1,
            archived: false,
            olderOnEbay: false,
            lastMessageAt: last?.[1] ?? NOW,
            lastMessageFrom: last?.[0].startsWith('s') === true ? 'seller' : 'buyer',
            ...more,
          },
          messages.map(([id, writtenAt]) => ({
            externalId: id,
            sender: id.startsWith('s') ? ('seller' as const) : ('buyer' as const),
            writtenAt,
            attachments: 0,
            piiRef: randomUUID(),
          })),
          NOW,
        ),
      );
    };
    const thread = async (id: string, companyIds = [one.companyId, two.companyId]) =>
      asUser(companyIds, (c) => web.thread(c, id, 200));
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
          piiRefs.map((piiRef) => ({ piiRef, channelAccountId: one.channelAccountId })),
        ),
      );
    /** An outbound write as the web queues one, and what became of it. */
    const write = async (operation: string) =>
      (
        await run((c) =>
          new OutboundWriteRepository(worker.db).insert(
            c,
            {
              channelAccountId: one.channelAccountId,
              provider: 'ebay',
              operation,
              urgent: true,
              idempotencyKey: randomUUID(),
              payload: {},
            },
            NOW,
          ),
        )
      ).id;
    const settle = (writeId: string, outcome: Record<string, unknown> | 'failed') =>
      run(async (c) => {
        const writes = new OutboundWriteRepository(worker.db);
        if (outcome === 'failed') {
          await writes.fail(c, writeId, { code: 'ebay.unconfirmed', attempted: true, at: NOW });
        } else await writes.sent(c, writeId, outcome, NOW);
        return work.settled(c, writeId, NOW);
      });
    return { workspaceId, userId, run, asUser, one, two, store, thread, forget, write, settle };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
    work = new EbayInboxRepository(worker.db);
    web = new EbayInboxRepository(app.db);
  }, 300_000);

  afterAll(async () => {
    await root.end();
    await app.db.destroy();
    await worker.db.destroy();
    await cluster.container.stop();
  });

  it('[CS-1][TEN-1][PERM-3] lists by view, newest first, for the companies the user may see only', async () => {
    const w = await world();
    const a = await w.store(w.one, 'c-a', [['b1', ago(3)]]);
    const b = await w.store(w.one, 'c-b', [['b1', ago(2)]], { unread: 0 });
    const c = await w.store(w.one, 'c-c', [['s1', ago(1)]], { unread: 0, archived: true });
    const d = await w.store(w.two, 'c-d', [['b1', ago(0)]]);
    const both = [w.one.companyId, w.two.companyId];
    const list = (
      companyIds: string[],
      view: 'open' | 'unread' | 'archived',
      filter: { companyId?: string; channelAccountId?: string } = {},
    ) => w.asUser(companyIds, (x) => web.list(x, { ...filter, view }, PAGE, CAP));
    const ids = async (...args: Parameters<typeof list>) =>
      (await list(...args)).items.map((i) => i.id);

    expect(await ids(both, 'open')).toEqual([d.id, b.id, a.id]);
    expect(await ids(both, 'unread')).toEqual([d.id, a.id]);
    expect(await ids(both, 'archived')).toEqual([c.id]);
    expect(await ids([w.one.companyId], 'open')).toEqual([b.id, a.id]);
    expect(await ids(both, 'open', { companyId: w.two.companyId })).toEqual([d.id]);
    expect(await ids(both, 'open', { channelAccountId: w.one.channelAccountId })).toEqual([
      b.id,
      a.id,
    ]);
    // The counts follow the filters, not the view.
    expect((await list([w.one.companyId], 'archived')).views).toEqual({
      open: 2,
      unread: 1,
      archived: 1,
    });
    expect(await w.thread(d.id, [w.one.companyId])).toBeUndefined();
    const other = await world();
    expect(await other.thread(a.id)).toBeUndefined();
    expect((await list(both, 'archived')).items[0]).toMatchObject({
      lastMessageFrom: 'seller',
      lastMessageAt: ago(1),
    });
  });

  it('[HLT-5][CS-1] the inbox is as old as its oldest account, and unread until each was read', async () => {
    const w = await world();
    const both = [w.one.companyId, w.two.companyId];
    const age = async (companyIds = both) =>
      (await w.asUser(companyIds, (c) => web.list(c, { view: 'open' }, PAGE, CAP))).updatedAt;
    await w.run((c) => work.read(c, w.one, ago(1), true));
    expect(await age()).toBeNull();
    expect(await age([w.one.companyId])).toEqual(ago(1));
    await w.run((c) => work.read(c, w.two, ago(5), true));
    expect(await age()).toEqual(ago(5));
    await w.run((c) => work.read(c, w.one, NOW, false));
    expect(await w.run((c) => work.account(c, w.one.channelAccountId))).toEqual({
      username: null,
      readAt: NOW,
      fullAt: ago(1),
    });
  });

  it('[CS-2][DP-5] when its text is deleted a conversation keeps its row, and never gets that text back', async () => {
    const w = await world();
    const { id } = await w.store(w.one, 'c-gone', [
      ['b1', ago(50)],
      ['s2', ago(40)],
    ]);
    const before = await w.thread(id);
    const refs = before?.messages.map((m) => m.piiRef) ?? [];
    expect(refs).toHaveLength(2);
    expect(before?.conversation.buyerRef).toBe(refs[1]);
    expect(await w.run((c) => work.activity(c, id))).toEqual({
      piiRefs: expect.arrayContaining(refs) as string[],
      deleteAfter: new Date(ago(40).getTime() + 30 * 86_400_000),
    });

    await w.forget(refs);
    const after = await w.thread(id);
    expect(after?.messages).toEqual([]);
    expect(after?.conversation).toMatchObject({ id, buyerRef: null, lastMessageAt: ago(40) });
    expect(await w.run((c) => work.activity(c, id))).toBeUndefined();
    const { rows } = await root.query<{ n: string }>(
      `SELECT count(*) AS n FROM app.ebay_messages WHERE conversation_id = $1`,
      [id],
    );
    expect(rows[0]?.n).toBe('0');

    // eBay still has the old messages: the next read knows not to fetch them again.
    const known = () =>
      w.run((c) =>
        work.known(c, w.one.channelAccountId, [{ externalId: 'c-gone', latestId: 's2' }]),
      );
    expect((await known()).get('c-gone')).toMatchObject({ deletedThrough: ago(40), stored: false });
    // The buyer writes again: only the new message is stored, whatever the read brings.
    await w.store(w.one, 'c-gone', [
      ['b1', ago(50)],
      ['s2', ago(40)],
      ['b3', ago(1)],
    ]);
    const again = await w.thread(id);
    expect(again?.messages.map((m) => m.writtenAt)).toEqual([ago(1)]);
    expect(again?.conversation.olderOnEbay).toBe(true);
    expect((await known()).get('c-gone')?.deletedThrough).toEqual(ago(40));
  });

  it('[CS-2][DEL-1] the messages of a deleted buyer are left out, and not asked for again', async () => {
    const w = await world();
    const { id } = await w.store(w.one, 'c-refused', [], {
      deletedThrough: ago(2),
      lastMessageAt: ago(2),
    });
    expect((await w.thread(id))?.messages).toEqual([]);
    const known = await w.run((c) =>
      work.known(c, w.one.channelAccountId, [{ externalId: 'c-refused', latestId: 'b1' }]),
    );
    expect(known.get('c-refused')?.deletedThrough).toEqual(ago(2));
  });

  it('[CS-1] the same messages read twice are stored once, and only new ones are news', async () => {
    const w = await world();
    const first = await w.store(w.one, 'c-twice', [['b1', ago(3)]]);
    expect(first).toMatchObject({ created: true, news: 1 });
    expect(await w.store(w.one, 'c-twice', [['b1', ago(3)]])).toMatchObject({
      id: first.id,
      created: false,
      news: 0,
    });
    // The seller's own messages are no news.
    expect(
      await w.store(w.one, 'c-twice', [
        ['b1', ago(3)],
        ['b2', ago(2)],
        ['s3', ago(1)],
      ]),
    ).toMatchObject({ news: 1 });
    const t = await w.thread(first.id);
    expect(t?.messages.map((m) => m.sender)).toEqual(['buyer', 'buyer', 'seller']);
    expect(t?.conversation.lastMessageFrom).toBe('seller');
  });

  it('[CS-1] a reply is kept once per client_ref, and follows its write to sent or failed', async () => {
    const w = await world();
    const { id } = await w.store(w.one, 'c-reply', [['b1', ago(3)]]);
    const clientRef = randomUUID();
    const reply = (ref = clientRef, at = ago(1)) =>
      w.asUser([w.one.companyId], (c) =>
        web.addReply(c, {
          conversationId: id,
          clientRef: ref,
          piiRef: randomUUID(),
          userId: w.userId,
          at,
        }),
      );
    const first = await reply();
    if (first === undefined || first === 'deleted') throw new Error('no reply');
    expect(first).toMatchObject({
      created: true,
      message: { state: 'sending', sender: 'seller', sentByName: 'Sam Packer' },
    });
    expect(await reply()).toEqual({ created: false, message: first.message });
    const writeId = await w.write('ebay.message_reply');
    await w.asUser([w.one.companyId], (c) => web.setReplyWrite(c, first.message.id, writeId));

    // eBay already shows it while the answer is on its way: it is not stored a second time.
    await w.store(w.one, 'c-reply', [
      ['b1', ago(3)],
      ['s2', ago(0.9)],
    ]);
    expect((await w.thread(id))?.messages).toHaveLength(2);
    expect(await w.settle(writeId, { message_id: 's2', sent_at: ago(0.9).toISOString() })).toBe(id);
    await w.store(w.one, 'c-reply', [
      ['b1', ago(3)],
      ['s2', ago(0.9)],
    ]);
    const t = await w.thread(id);
    expect(t?.messages.map((m) => [m.sender, m.state, m.writtenAt])).toEqual([
      ['buyer', 'sent', ago(3)],
      ['seller', 'sent', ago(0.9)],
    ]);
    expect(t?.conversation).toMatchObject({
      lastMessageAt: ago(0.9),
      lastMessageFrom: 'seller',
    });

    const second = await reply(randomUUID(), ago(0.5));
    if (second === undefined || second === 'deleted') throw new Error('no reply');
    const lost = await w.write('ebay.message_reply');
    await w.asUser([w.one.companyId], (c) => web.setReplyWrite(c, second.message.id, lost));
    await w.settle(lost, 'failed');
    const states = async () => (await w.thread(id))?.messages.map((m) => m.state);
    expect(await states()).toEqual(['sent', 'sent', 'failed']);

    // Not for another company's user, and not once the text is gone.
    const from = (companyIds: string[]) =>
      w.asUser(companyIds, (c) =>
        web.addReply(c, {
          conversationId: id,
          clientRef: randomUUID(),
          piiRef: randomUUID(),
          userId: w.userId,
          at: NOW,
        }),
      );
    expect(await from([w.two.companyId])).toBeUndefined();
    await w.forget((await w.thread(id))?.messages.map((m) => m.piiRef) ?? []);
    expect(await from([w.one.companyId])).toBe('deleted');
  });

  it('[CS-1] what is read or archived here stands until eBay has it, then eBay’s own state counts', async () => {
    const w = await world();
    const { id } = await w.store(w.one, 'c-flags', [['b1', ago(3)]], { unread: 2 });
    const change = (set: { read?: boolean; archived?: boolean }) =>
      w.asUser([w.one.companyId], (c) => web.update(c, id, set, NOW));
    const now = async () => {
      const c = (await w.thread(id))?.conversation;
      return [c?.unread, c?.archived];
    };
    expect(await change({ read: true })).toMatchObject({ changed: ['read'] });
    expect(await change({ read: true })).toMatchObject({ changed: [] });
    expect(await change({ archived: true })).toMatchObject({ changed: ['archived'] });
    const [read, archive] = [
      await w.write('ebay.conversation_update'),
      await w.write('ebay.conversation_update'),
    ];
    await w.asUser([w.one.companyId], async (c) => {
      await web.setChangeWrite(c, id, 'read', read);
      await web.setChangeWrite(c, id, 'archived', archive);
    });
    const ebaySays = () =>
      w.run((c) =>
        work.setStates(
          c,
          w.one.channelAccountId,
          [{ externalId: 'c-flags', unread: 2, archived: false }],
          NOW,
        ),
      );
    await ebaySays();
    expect(await now()).toEqual([0, true]);
    await w.settle(read, {});
    await ebaySays();
    expect(await now()).toEqual([2, true]);
    await w.settle(archive, 'failed');
    await ebaySays();
    expect(await now()).toEqual([2, false]);
    // Unread again by hand: at least one.
    await change({ read: true });
    expect(await change({ read: false })).toMatchObject({ changed: ['read'] });
    expect(await now()).toEqual([1, false]);
    // A write that a later change replaced is no longer the one to send.
    const later = await w.write('ebay.conversation_update');
    await w.asUser([w.one.companyId], (c) => web.setChangeWrite(c, id, 'read', later));
    expect(await w.run((c) => work.isCurrentChange(c, read))).toBe(false);
    expect(await w.run((c) => work.isCurrentChange(c, later))).toBe(true);
    expect(
      await w.asUser([w.two.companyId], (c) => web.update(c, id, { read: true }, NOW)),
    ).toBeUndefined();
  });

  it('[CS-1] a conversation without an order is matched with new orders for its listing', async () => {
    const w = await world();
    const listing = randomUUID();
    await root.query(
      `INSERT INTO app.listings (workspace_id, id, origin, channel_account_id, provider,
                                 external_sku, external_id, title, discovered_at, last_seen_at,
                                 updated_at)
       VALUES ($1, $2, 'ebay', $3, 'ebay', 'SKU-1', '110000000101', 'Blue mug', $4, $4, $4)`,
      [w.workspaceId, listing, w.one.channelAccountId, NOW],
    );
    const order = async (ref: string, createdAt: Date) => {
      const id = randomUUID();
      const piiRef = randomUUID();
      await root.query(
        `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, origin, provider,
                                 external_order_id, pii_subject, pii_ref, status, raw_status,
                                 placed_at, source_updated_at, tax_point_date, goods_pence,
                                 gross_pence, stock_moves, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'ebay', 'ebay', $5, $5, $6, 'dispatched', 'x', $7::timestamptz, $7,
                 $7::date, 100, 100, false, $7, $7)`,
        [w.workspaceId, id, w.one.companyId, w.one.channelAccountId, ref, piiRef, createdAt],
      );
      await root.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
                                      external_line_id, listing_id, quantity, unit_gross_pence,
                                      line_gross_pence, provisional_rate_bp, stored_unmapped,
                                      created_at)
         VALUES ($1, $2, $3, $4, 1, '1', $5, 1, 100, 100, 2000, false, $6)`,
        [w.workspaceId, randomUUID(), w.one.companyId, id, listing, createdAt],
      );
      return { id, piiRef };
    };
    const { id } = await w.store(w.one, 'c-order', [['b1', ago(3)]], { itemId: '110000000101' });
    await w.store(w.one, 'c-none', [['b1', ago(3)]]);
    const check = () => w.run((c) => work.withoutOrder(c, w.one.channelAccountId, 20));
    expect(await check()).toEqual([]);
    const first = await order('25-1', ago(5));
    const second = await order('25-2', ago(4));
    const [found] = await check();
    expect(found).toMatchObject({ id, orders: [second, first] });
    // Asked, and none was this buyer's: only a newer order is worth asking about again.
    await w.run((c) => work.linkOrder(c, id, null, ago(3.5)));
    expect(await check()).toEqual([]);
    const third = await order('25-3', ago(2));
    expect((await check())[0]?.orders).toEqual([third]);
    await w.run((c) => work.linkOrder(c, id, third.id, NOW));
    expect(await check()).toEqual([]);
    expect((await w.thread(id))?.conversation).toMatchObject({
      orderId: third.id,
      orderRef: '25-3',
      itemTitle: 'Blue mug',
    });
  });

  it('[CS-1][TEN-1] saved replies are the workspace’s, kept as one ordered list', async () => {
    const w = await world();
    const other = await world();
    const [a, b] = [
      { id: randomUUID(), name: 'Thanks', text: 'Thank you.' },
      { id: randomUUID(), name: 'Late', text: 'Sorry it is late.' },
    ];
    const put = (list: { id: string; name: string; text: string }[]) =>
      w.asUser([], (c) => web.putTemplates(c, list));
    await put([a, b]);
    expect(await w.asUser([], (c) => web.templates(c))).toEqual([a, b]);
    await put([{ ...b, name: 'Late post' }, a]);
    expect(await w.asUser([], (c) => web.templates(c))).toEqual([{ ...b, name: 'Late post' }, a]);
    expect(await other.asUser([], (c) => web.templates(c))).toEqual([]);
    await put([]);
    expect(await w.asUser([], (c) => web.templates(c))).toEqual([]);
  });
});
