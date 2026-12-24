import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  amazonInboundAddress,
  amazonTokensIn,
  messageTextExpiry,
  Notifier,
  type TenantContext,
} from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AmazonInboxRepository,
  amazonReplyWrite,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  DeletionLog,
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
import { AccessTokenCache, type OutboundPorts } from '@omnibridge/provider-kit';
import {
  MOCK_BUYER,
  MockMailbox,
  MockOutbox,
  relayEmail,
  type MockRelayEmail,
} from '@omnibridge/provider-mocks';
import {
  mailboxServer,
  MailUnavailable,
  openMailbox,
  sendingServer,
} from '@omnibridge/provider-zoho-mail';
import type { JobQueue, PreparingJob } from '@omnibridge/queue';
import { scanDatabaseForMarkers, startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { VaultClient, VaultError } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestVault, type TestVault } from '../../pii-vault/src/testing.ts';
import { readAmazonMailbox, type AmazonMailDeps, type AmazonMailRun } from './amazon-mail.ts';
import {
  amazonMessageTestHandler,
  amazonReplyOperations,
  amazonReplySettled,
} from './amazon-replies.ts';
import { gateAmazonAccounts } from './amazon.ts';
import { piiExpiryHandler } from './deletion.ts';
import { ebayMessagesKeepHandler } from './ebay-messages.ts';
import { outboundSendHandler } from './outbound.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => (lines.push(line), true) },
});
const NOTHING: AmazonMailRun = {
  stored: 0,
  known: 0,
  waiting: 0,
  failed: 0,
  tests: 0,
  refused: {},
};
const orderRef = () =>
  `202-${String(1_000_000 + Math.floor(Math.random() * 8_999_999))}-${String(1_000_000 + Math.floor(Math.random() * 8_999_999))}`;
const buyer = () => `piimark-${randomBytes(5).toString('hex')}@marketplace.amazon.co.uk`;

/** A virus scanner that knows two words, as clamd answers them. */
async function fakeClamd(): Promise<{ port: number; server: Server }> {
  const server = createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (!got.subarray(-4).equals(Buffer.alloc(4))) return;
      const reply = got.includes('SYNTHETIC-VIRUS')
        ? 'stream: Synthetic-Test FOUND\0'
        : got.includes('SYNTHETIC-ERROR')
          ? 'stream: scan failed ERROR\0'
          : 'stream: OK\0';
      socket.end(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { server, port: typeof address === 'object' && address !== null ? address.port : 0 };
}

/**
 * T-1803 in the worker (CS-6, AT-28): from an email in the mailbox to a message in one account's
 * inbox. Anybody can write to the address, so everything that is not Amazon's own is thrown away.
 */
describe('Amazon buyer messages come in (CS-6, AT-28)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let root: pg.Pool;
  let vaultRoot: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let vaultServer: TestVault;
  let vault: VaultClient;
  let deletion: VaultClient;
  let inbox: AmazonInboxRepository;
  let deps: AmazonMailDeps;
  let clamd: Awaited<ReturnType<typeof fakeClamd>>;
  let credentials: AccountCredentials;
  let clock = new Date();
  const mailbox = new MockMailbox();
  const outbox = new MockOutbox();
  let outboxPort = 0;
  let ports: Omit<OutboundPorts, 'writes' | 'dispatch'>;
  const labelsDir = mkdtempSync(join(tmpdir(), 'ob-labels-'));
  const kept: { workspaceId: string; conversationId: string }[] = [];

  const run = (more: Partial<AmazonMailDeps> = {}) => readAmazonMailbox({ ...deps, ...more });

  /** A workspace with an Amazon account that Amazon has confirmed, and its own address. */
  const seller = async () => {
    const workspaceId = randomUUID();
    const inW = <T>(fn: (c: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId }, fn);
    await tenancy.run({ workspaceId, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Amazon messages test' }),
    );
    const companyId = await inW((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Msg Ltd',
        tradingName: 'Msg',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      }),
    );
    const amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    const account = async () => {
      const channelAccountId = await inW((c) =>
        new ChannelAccountRepository(db.db).create(c, {
          companyId,
          provider: 'amazon',
          displayName: 'Amazon UK',
        }),
      );
      const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
      await inW((c) =>
        amazon.authorise(c, { channelAccountId, companyId, sellingPartnerId }, clock),
      );
      await inW((c) => amazon.confirm(c, channelAccountId, clock, clock));
      await inW((c) => credentials.replace(c, channelAccountId, 'amazon', new Secret('synthetic')));
      const token = randomBytes(16).toString('hex');
      await inW((c) => inbox.start(c, { channelAccountId, companyId }, token, clock));
      return { id: channelAccountId, to: amazonInboundAddress(token) };
    };
    const order = async (accountId: string, ref = orderRef()) => {
      const id = randomUUID();
      await root.query(
        `INSERT INTO app.orders
                (workspace_id, id, company_id, origin, provider, channel_account_id,
                 external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
                 tax_point_date, goods_pence, gross_pence, stock_moves, created_at, updated_at)
         VALUES ($1, $2, $3, 'amazon', 'amazon', $4, $5, $5, 'dispatched', 'Shipped', $6, $6,
                 '2026-12-22', 100, 100, true, $6, $6)`,
        [workspaceId, id, companyId, accountId, ref, clock],
      );
      return { id, ref };
    };
    return { workspaceId, inW, account, order };
  };
  type Seller = Awaited<ReturnType<typeof seller>>;

  /** An email in the mailbox, `hoursAgo` old. */
  const arrives = (mail: MockRelayEmail, hoursAgo = 0) =>
    mailbox.deliver(relayEmail(mail), new Date(clock.getTime() - hoursAgo * HOUR));
  const conversations = async (accountId: string) =>
    (
      await root.query<{
        id: string;
        order_id: string | null;
        unread: string;
        done: boolean;
        older_deleted: boolean;
        messages: number;
      }>(
        `SELECT v.id, v.order_id, v.unread, v.done, v.older_deleted,
                (SELECT count(*)::int FROM app.amazon_messages m WHERE m.conversation_id = v.id) AS messages
           FROM app.amazon_conversations v WHERE v.channel_account_id = $1
          ORDER BY v.created_at, v.last_message_at`,
        [accountId],
      )
    ).rows;
  const messages = async (accountId: string) =>
    (
      await root.query<{
        id: string;
        conversation_id: string;
        pii_ref: string;
        written_at: Date;
        files_left_out: string;
        files: { id: string; content_type: string; size_bytes: number; state: string }[];
      }>(
        `SELECT m.id, m.conversation_id, m.pii_ref, m.written_at, m.files_left_out,
                (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'content_type', f.content_type,
                          'size_bytes', f.size_bytes, 'state', f.state) ORDER BY f.position), '[]')
                   FROM app.amazon_message_files f WHERE f.message_id = m.id) AS files
           FROM app.amazon_messages m WHERE m.channel_account_id = $1 ORDER BY m.written_at, m.id`,
        [accountId],
      )
    ).rows;
  const words = async (s: Seller, piiRef: string) =>
    (await vault.readFull({ workspaceId: s.workspaceId, piiRef, purpose: 'inbox' })).fields;
  const notices = async (accountId: string) =>
    (
      await root.query<{ type: string; kind: string; id: string; open: boolean }>(
        `SELECT type, record_kind AS kind, record_id AS id, resolved_at IS NULL AS open
           FROM app.notifications WHERE channel_account_id = $1 ORDER BY type, record_id`,
        [accountId],
      )
    ).rows;
  const storedFiles = (s: Seller) => {
    const dir = join(labelsDir, 'messages', s.workspaceId);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };
  const jobOf = <P>(workspaceId: string, type: string, payload: P): PreparingJob<P> => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: workspaceId,
      idempotency_key: randomUUID(),
      attempt: 1,
      type,
      payload,
    },
    payload,
    attempt: 1,
    progress: () => Promise.resolve(),
  });
  /** The jobs that move a conversation's deletion dates, then the hourly expiry run. */
  const expire = async (s: Seller) => {
    const keep = ebayMessagesKeepHandler({ tenancy, inbox, vault, now: () => clock });
    for (const { workspaceId, conversationId } of kept.splice(0))
      await keep.prepare(
        jobOf(workspaceId, 'amazon.messages_keep', { conversation_id: conversationId }),
      );
    const handler = piiExpiryHandler({
      vault: deletion,
      log: new DeletionLog(db.db),
      erasures: new ErasureRequestRepository(db.db),
      logger,
      now: () => clock,
    });
    const job = jobOf(s.workspaceId, 'pii.expiry', {});
    const result = await handler.prepare(job);
    await s.inW((ctx) => handler.commit({ ...job, ctx }, result));
  };

  const outgoing = () => ({
    server: sendingServer({ mode: 'mock', mocksUrl: 'http://127.0.0.1:1', mockPort: outboxPort }),
    password: new Secret('synthetic'),
    timeoutMs: 3_000,
  });
  /** A conversation with one message, and replies to it as the web app makes them. */
  const conversation = async () => {
    const s = await seller();
    const { id: accountId, to } = await s.account();
    const from = buyer();
    const writes = (text: string, hoursAgo = 0) =>
      arrives({ to, from, subject: 'PIIMARK-Question', text: `PIIMARK-${text}` }, hoursAgo);
    writes('Where is it?', 2);
    await run();
    const id = (await conversations(accountId))[0]?.id ?? '';
    const userId = randomUUID();
    await tenancy.run({ workspaceId: s.workspaceId, companyIds: [], userId }, (c) =>
      new UserRepository(db.db).create(c, {
        id: userId,
        email: `${userId}@example.test`,
        name: 'Sam Packer',
      }),
    );
    const reply = async (text: string, fields: Record<string, string> = {}) => {
      const { pii_ref } = await vault.ingest({
        workspace_id: s.workspaceId,
        kind: 'amazon_message',
        channel: 'amazon',
        channel_account_id: accountId,
        subject_type: 'conversation',
        subject_id: id,
        delete_after: messageTextExpiry(clock, clock).toISOString(),
        fields: {
          message_body: text,
          subject: 'PIIMARK-Question',
          buyer_address: from,
          ...fields,
        },
      });
      const writeId = await s.inW(async (c) => {
        const added = await inbox.addReply(c, {
          conversationId: id,
          clientRef: randomUUID(),
          piiRef: pii_ref,
          userId,
          at: clock,
        });
        if (added === undefined || added === 'deleted') throw new Error('no reply');
        const write = await new OutboundWriteRepository(db.db).insert(
          c,
          amazonReplyWrite({ id, channelAccountId: accountId }, added.message),
          clock,
        );
        await inbox.setReplyWrite(c, added.message.id, write.id);
        return write.id;
      });
      const state = async () => {
        const row = (
          await root.query<{ message: string; write: string; code: string | null }>(
            `SELECT m.state AS message, w.state AS write, w.last_error_code AS code
               FROM app.amazon_messages m JOIN app.outbound_writes w ON w.id = m.write_id
              WHERE w.id = $1`,
            [writeId],
          )
        ).rows[0];
        const why = lines
          .map((l) => JSON.parse(l) as { event?: string; errorCode?: string })
          .findLast((l) => l.event === 'amazon_mail.reply_failed')?.errorCode;
        return row?.write === 'failed' ? { ...row, why } : row;
      };
      return { writeId, piiRef: pii_ref, state };
    };
    const send = async (
      writeId: string,
      more: Partial<Parameters<typeof amazonReplyOperations>[0]> = {},
    ) => {
      const handler = outboundSendHandler({
        ports: {
          ...ports,
          writes: new OutboundWriteRepository(db.db),
          dispatch: () => Promise.resolve(),
        },
        operations: amazonReplyOperations({
          adapter: () =>
            Promise.resolve({
              authenticate: () =>
                Promise.resolve({
                  token: new Secret('synthetic-access'),
                  expiresAt: new Date(clock.getTime() + HOUR),
                }),
            }),
          mail: outgoing(),
          vault,
          inbox,
          tenancy,
          logger,
          now: () => clock,
          ...more,
        }),
        settled: amazonReplySettled({ inbox, queue: deps.queue, now: () => clock }),
        logger,
      });
      const job = jobOf(s.workspaceId, 'outbound.send', { write_id: writeId });
      const result = await handler.prepare(job);
      return s.inW((ctx) => handler.commit({ ...job, ctx }, result));
    };
    const row = async () =>
      (
        await root.query<{ last_message_from: string; waiting_since: Date | null }>(
          'SELECT last_message_from, waiting_since FROM app.amazon_conversations WHERE id = $1',
          [id],
        )
      ).rows[0];
    return { s, id, accountId, to, from, writes, reply, send, row };
  };

  beforeAll(async () => {
    clamd = await fakeClamd();
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    root = new pg.Pool({ connectionString: main.container.getConnectionUri(), max: 1 });
    vaultRoot = new pg.Pool({ connectionString: pii.container.getConnectionUri(), max: 1 });
    vaultServer = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
      labelsDir,
      now: () => clock,
    });
    const client = (token: string) => new VaultClient({ baseUrl: vaultServer.baseUrl, token });
    vault = client(vaultServer.tokens.worker);
    deletion = client(vaultServer.tokens.deletion);
    db = createMainDb({ ...main.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    inbox = new AmazonInboxRepository(db.db);
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({
        keyring: parseKeyring('secrets', generateKekLine(1)),
        logger,
        environment: 'mock',
      }),
    );
    const mockPort = await mailbox.listen();
    outboxPort = await outbox.listen();
    const queue: Pick<JobQueue, 'send'> = {
      send: (_def, input) => {
        kept.push({
          workspaceId: input.ctx.workspaceId,
          conversationId: (input.payload as { conversation_id: string }).conversation_id,
        });
        return Promise.resolve({ id: randomUUID(), created: true });
      },
    };
    deps = {
      mailbox: () =>
        openMailbox({
          server: mailboxServer({ mode: 'mock', mocksUrl: 'http://127.0.0.1:1', mockPort }),
          user: 'amazon-msg@omnibridge.co.uk',
          password: new Secret('synthetic'),
          timeoutMs: 3_000,
        }),
      tenancy,
      accounts: gateAmazonAccounts(
        new ConnectionRepository(db.db, { environment: 'mock' }),
        new AmazonAccountRepository(db.db, { environment: 'mock' }),
      ),
      inbox,
      vault,
      clamd: { host: '127.0.0.1', port: clamd.port, timeoutMs: 5_000 },
      notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      queue,
      logger,
      now: () => clock,
    };
    ports = {
      tenancy,
      accounts: deps.accounts,
      credentials,
      health: new ConnectionRepository(db.db, { environment: 'mock' }),
      notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      tokens: new AccessTokenCache(),
      governor: {
        admit: () => Promise.resolve({ ok: true, usageRecorded: false }),
        run: (_input, fn) => fn(),
      },
      now: () => clock,
    };
  }, 300_000);

  beforeEach(() => {
    // The mailbox tells whole seconds.
    clock = new Date(Math.floor(Date.now() / 1000) * 1000);
    mailbox.clear();
    mailbox.down = false;
    mailbox.refuses.clear();
    outbox.sent.length = 0;
    outbox.down = false;
    outbox.silent = false;
    outbox.answer = undefined;
    kept.length = 0;
    lines.length = 0;
  });

  afterAll(async () => {
    await mailbox.close();
    await outbox.close();
    clamd.server.close();
    await vaultServer.close();
    await db.destroy();
    await root.end();
    await vaultRoot.end();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[AT-28][CS-6][DP-5] a buyer’s message lands in its own account’s inbox only, and leaves the mailbox', async () => {
    const [s, other] = [await seller(), await seller()];
    const [mine, sister, theirs] = [await s.account(), await s.account(), await other.account()];
    const order = await s.order(mine.id);
    const subject = `PIIMARK-Question from Kim (Order: ${order.ref})`;
    arrives({ to: mine.to, subject, text: 'PIIMARK-Where is it?' }, 2);
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    expect(mailbox.uids).toEqual([]);

    const [conversation] = await conversations(mine.id);
    expect(conversation).toMatchObject({
      order_id: order.id,
      unread: '1',
      done: false,
      messages: 1,
    });
    const [message] = await messages(mine.id);
    expect(message?.written_at).toEqual(new Date(clock.getTime() - 2 * HOUR));
    expect(await words(s, message?.pii_ref ?? '')).toEqual({
      message_body: 'PIIMARK-Where is it?',
      subject,
      sender_address: MOCK_BUYER,
    });
    expect(await conversations(sister.id)).toEqual([]);
    expect(await conversations(theirs.id)).toEqual([]);
    expect(await notices(mine.id)).toEqual([
      { type: 'cs.amazon_message', kind: 'amazon_conversation', id: conversation?.id, open: true },
    ]);
    expect(kept).toEqual([{ workspaceId: s.workspaceId, conversationId: conversation?.id }]);
    // Nothing of what the buyer wrote is anywhere but in the vault.
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(await scanDatabaseForMarkers(pii)).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/PIIMARK|marketplace\.amazon/i);
    const { rows } = await root.query('SELECT app.amazon_mailbox_read_at() AS at');
    expect(rows).toEqual([{ at: clock }]);
  });

  it('[AT-28] an email that is not Amazon’s is thrown away, counted by its reason, and never logged', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const text = 'PIIMARK-Pay here';
    arrives({ to, text, authentication: '' });
    arrives({ to, text, authentication: 'mx.zohomail.eu; dkim=fail header.d=amazon.co.uk' });
    arrives({ to, text, from: 'Kim <piimark-kim@example.com>' });
    arrives({ to: amazonInboundAddress(randomBytes(16).toString('hex')), text });
    arrives({ to: 'amazon-msg@omnibridge.co.uk', text });
    expect(await run()).toEqual({
      ...NOTHING,
      refused: { signature: 2, sender: 1, unknown_address: 1, address: 1 },
    });
    expect(mailbox.uids).toEqual([]);
    expect(await messages(id)).toEqual([]);
    expect(await notices(id)).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toMatch(/PIIMARK|example\.com|marketplace\.amazon/i);
    const { rows } = await vaultRoot.query(
      'SELECT 1 FROM vault.records WHERE workspace_id = $1 AND NOT canary',
      [s.workspaceId],
    );
    expect(rows).toEqual([]);
  });

  it('[AT-28][TEN-2] an order of another account: not stored anywhere, and the address’s own account is told', async () => {
    const [s, other] = [await seller(), await seller()];
    const [mine, sister, theirs] = [await s.account(), await s.account(), await other.account()];
    const refs = [await s.order(sister.id), await other.order(theirs.id)].map((o) => o.ref);
    const own = await s.order(mine.id);
    arrives({ to: mine.to, subject: `PIIMARK-Order: ${refs[0] ?? ''}` }, 1);
    arrives({ to: mine.to, text: `PIIMARK-${own.ref} and ${refs[1] ?? ''}` }, 3);
    expect(await run()).toEqual({ ...NOTHING, refused: { other_order: 2 } });
    expect(mailbox.uids).toEqual([]);
    for (const a of [mine, sister, theirs]) expect(await messages(a.id)).toEqual([]);
    expect(await notices(mine.id)).toEqual([
      { type: 'cs.amazon_message_refused', kind: 'channel_account', id: mine.id, open: true },
    ]);
    expect(await notices(sister.id)).toEqual([]);
    expect(await notices(theirs.id)).toEqual([]);
  });

  it('[CS-6][NTF-1] each message that could not be shown is news again, also after the last was read', async () => {
    const [s, other] = [await seller(), await seller()];
    const [mine, theirs] = [await s.account(), await other.account()];
    const { ref } = await other.order(theirs.id);
    const notice = async () =>
      (
        await root.query<{ version: string; open: boolean }>(
          `SELECT version::text, resolved_at IS NULL AS open FROM app.notifications
            WHERE channel_account_id = $1 AND type = 'cs.amazon_message_refused'`,
          [mine.id],
        )
      ).rows;
    arrives({ to: mine.to, subject: `Order: ${ref}` }, 1);
    await run();
    // A user's read mark counts for this version only.
    expect(await notice()).toEqual([{ version: '1', open: true }]);
    arrives({ to: mine.to, subject: `Order: ${ref}` }, 1);
    await run();
    expect(await notice()).toEqual([{ version: '2', open: true }]);
  });

  it('[CS-6] an email it cannot delete, or a mailbox it cannot search, fails the run', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const readAt = async () =>
      (await root.query<{ at: Date | null }>('SELECT app.amazon_mailbox_read_at() AS at')).rows[0]
        ?.at;
    const before = await readAt();
    clock = new Date(clock.getTime() + 60_000);
    arrives({ to });
    mailbox.refuses.add('SEARCH');
    await expect(run()).rejects.toBeInstanceOf(MailUnavailable);
    mailbox.refuses.clear();
    mailbox.refuses.add('EXPUNGE');
    await expect(run()).rejects.toBeInstanceOf(MailUnavailable);
    expect(await readAt()).toEqual(before);
    expect(mailbox.uids.length).toBe(1);
    mailbox.refuses.clear();
    // Stored by the run that failed, so it is only deleted now.
    expect(await run()).toEqual({ ...NOTHING, known: 1 });
    expect((await messages(id)).length).toBe(1);
    expect(mailbox.uids).toEqual([]);
  });

  it('[CS-6] an order that has not come in yet: the email waits an hour for it, and no longer', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const [late, never] = [orderRef(), orderRef()];
    arrives({ to, subject: `Order: ${late}` });
    arrives({ to, subject: `Order: ${never}` });
    expect(await run()).toEqual({ ...NOTHING, waiting: 2 });
    expect(mailbox.uids.length).toBe(2);
    expect(await notices(id)).toEqual([]);
    const order = await s.order(id, late);
    clock = new Date(clock.getTime() + 59 * 60_000);
    expect(await run()).toEqual({ ...NOTHING, stored: 1, waiting: 1 });
    expect((await conversations(id)).map((c) => c.order_id)).toEqual([order.id]);
    clock = new Date(clock.getTime() + 60_000);
    expect(await run()).toEqual({ ...NOTHING, refused: { other_order: 1 } });
    expect(mailbox.uids).toEqual([]);
  });

  it('[AT-28] a disconnected account takes nothing in', async () => {
    const s = await seller();
    const [gone, unconfirmed] = [await s.account(), await s.account()];
    await root.query('UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1', [
      gone.id,
    ]);
    await root.query(
      'UPDATE app.amazon_accounts SET checked_at = NULL, uk_confirmed_at = NULL WHERE channel_account_id = $1',
      [unconfirmed.id],
    );
    arrives({ to: gone.to });
    arrives({ to: unconfirmed.to });
    // An account that is being authorised again is checked within minutes: its message waits.
    expect(await run()).toEqual({ ...NOTHING, waiting: 1, refused: { unknown_address: 1 } });
    clock = new Date(clock.getTime() + HOUR);
    expect(await run()).toEqual({ ...NOTHING, refused: { disconnected: 1 } });
    expect(mailbox.uids).toEqual([]);
    expect(await messages(unconfirmed.id)).toEqual([]);
  });

  it('[CS-6] the same buyer goes on in one conversation, another buyer never joins it', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const [one, two] = [await s.order(id), await s.order(id)];
    const [kim, lee] = [buyer(), buyer()];
    arrives({ to, from: kim, text: 'PIIMARK-First' }, 9);
    arrives({ to, from: `K <${kim.toUpperCase()}>`, subject: `Order: ${one.ref}` }, 8);
    arrives({ to, from: lee, text: 'PIIMARK-Other' }, 7);
    arrives({ to, from: kim, subject: `Order: ${two.ref}` }, 6);
    arrives({ to, from: kim, subject: `Re: Order: ${one.ref}` }, 5);
    expect(await run()).toEqual({ ...NOTHING, stored: 5 });
    const all = await conversations(id);
    expect(all.map((c) => [c.order_id, c.messages]).sort()).toEqual(
      [
        [one.id, 3],
        [two.id, 1],
        [null, 1],
      ].sort(),
    );
    // Done, and the buyer writes again: it is open again.
    const first = all.find((c) => c.order_id === one.id);
    await root.query('UPDATE app.amazon_conversations SET done = true, unread = 0 WHERE id = $1', [
      first?.id,
    ]);
    arrives({ to, from: kim, subject: `Order: ${one.ref}` });
    await run();
    expect((await conversations(id)).find((c) => c.id === first?.id)).toMatchObject({
      done: false,
      unread: '1',
      messages: 4,
    });
  });

  it('[CS-6][SEC-2] a file is kept only once the scan says it is clean; the others are named and gone', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const photo = Buffer.concat([Buffer.from('PIIMARK-photo'), randomBytes(2_000)]);
    arrives({
      to,
      files: [
        { name: 'PIIMARK-photo.jpg', contentType: 'image/jpeg', content: photo },
        { name: 'PIIMARK-bad.exe', content: Buffer.from('SYNTHETIC-VIRUS') },
        { name: 'PIIMARK-odd.zip', content: Buffer.from('SYNTHETIC-ERROR') },
        { name: 'PIIMARK-film.mp4', content: Buffer.alloc(10 * 1024 * 1024 + 1, 7) },
      ],
    });
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    const [m] = await messages(id);
    expect(m?.files.map((f) => [f.content_type, f.state])).toEqual([
      ['image/jpeg', 'clean'],
      ['application/octet-stream', 'infected'],
      ['application/zip', 'scan_failed'],
    ]);
    expect(m?.files[0]?.size_bytes).toBe(photo.length);
    expect(m?.files_left_out).toBe('1');
    expect(storedFiles(s)).toEqual([`${m?.files[0]?.id ?? ''}.bin`]);
    expect(JSON.parse((await words(s, m?.pii_ref ?? '')).file_names ?? '[]')).toEqual([
      'PIIMARK-photo.jpg',
      'PIIMARK-bad.exe',
      'PIIMARK-odd.zip',
    ]);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
  });

  it('[CS-6][SEC-2] while the scanner is away an email with a file waits; the ones after it come in', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    arrives(
      { to, text: 'PIIMARK-See photo', files: [{ name: 'a.txt', content: Buffer.from('x') }] },
      2,
    );
    arrives({ to, text: 'PIIMARK-Hello' }, 1);
    expect(await run({ clamd: { host: '127.0.0.1', port: 1, timeoutMs: 1_000 } })).toEqual({
      ...NOTHING,
      stored: 1,
      failed: 1,
    });
    expect(mailbox.uids.length).toBe(1);
    expect(lines.join('\n')).not.toContain('PIIMARK');
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    expect((await messages(id)).map((m) => m.files.length)).toEqual([1, 0]);
  });

  /** The vault, with another answer to a message it is given. */
  const vaultWith = (ingest: VaultClient['ingest']): Partial<AmazonMailDeps> => ({
    vault: {
      ingest,
      sameSender: (r) => vault.sameSender(r),
      storeMessageFile: (r) => vault.storeMessageFile(r),
      setExpiry: (r) => vault.setExpiry(r),
    },
  });

  it('[CS-6][AT-28] an email that ends the process twice is gone at the third run, and the next one comes in', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    arrives({ to, text: 'PIIMARK-Ends it' }, 2);
    arrives({ to, text: 'PIIMARK-Behind it' }, 1);
    const first = mailbox.uids[0] ?? 0;
    // The process ends while it reads the email: nothing after the mark happens.
    const ends = () =>
      new Promise<void>((ended) => {
        void run({
          mailbox: async () => {
            const box = await deps.mailbox();
            return {
              ...box,
              mark: async (uid, tries) => {
                await box.mark(uid, tries);
                await box.close();
                ended();
                await new Promise(() => undefined);
              },
            };
          },
        });
      });
    await ends();
    await ends();
    expect(mailbox.uids).toHaveLength(2);
    expect(mailbox.flags(first)).toHaveLength(2);
    expect(await run()).toEqual({ ...NOTHING, stored: 1, refused: { ended_reading: 1 } });
    expect(mailbox.uids).toEqual([]);
    const [m, ...more] = await messages(id);
    expect(more).toEqual([]);
    expect(await words(s, m?.pii_ref ?? '')).toMatchObject({ message_body: 'PIIMARK-Behind it' });
    expect(lines.join('\n')).not.toContain('PIIMARK');
  });

  it('[CS-6] an email that was read, but whose note stays on, is no such end', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    arrives({ to });
    // The mailbox goes away right after the email was read.
    const drops: Partial<AmazonMailDeps> = {
      mailbox: async () => ({
        ...(await deps.mailbox()),
        unmark: () => Promise.reject(new MailUnavailable({ code: 'refused_command' })),
      }),
    };
    for (let i = 0; i < 3; i += 1) await expect(run(drops)).rejects.toBeInstanceOf(MailUnavailable);
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    expect(await messages(id)).toHaveLength(1);
  });

  it('[CS-6] waiting for an order, the scanner or the vault is no such end, however often', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const ref = orderRef();
    arrives({ to, subject: `Order: ${ref}` });
    arrives({ to, files: [{ name: 'a.txt', content: Buffer.from('x') }] });
    const away = { clamd: { host: '127.0.0.1', port: 1, timeoutMs: 1_000 } };
    const noVault = vaultWith(() => Promise.reject(new VaultError(503, 'unavailable')));
    for (const how of [away, away, away, noVault, noVault, noVault])
      expect(await run(how)).toEqual({ ...NOTHING, waiting: 1, failed: 1 });
    expect(mailbox.uids.flatMap((uid) => mailbox.flags(uid))).toEqual([]);
    await s.order(id, ref);
    expect(await run()).toEqual({ ...NOTHING, stored: 2 });
  });

  it('[CS-6][TEN-1][PLAT-2] a closed workspace’s emails go at once, and hold nobody else’s back', async () => {
    const [gone, other] = [await seller(), await seller()];
    const [closed, open] = [await gone.account(), await other.account()];
    await root.query("UPDATE app.workspaces SET status = 'archived' WHERE id = $1", [
      gone.workspaceId,
    ]);
    await deletion.delete({
      workspace_id: gone.workspaceId,
      run_id: randomUUID(),
      trigger: 'workspace_closure',
      scope: { type: 'workspace' },
    });
    for (const hours of [4, 3, 2]) arrives({ to: closed.to }, hours);
    arrives({ to: open.to }, 1);
    expect(await run()).toEqual({ ...NOTHING, stored: 1, refused: { unknown_address: 3 } });
    expect(mailbox.uids).toEqual([]);
    expect(await messages(open.id)).toHaveLength(1);
    expect(await messages(closed.id)).toEqual([]);
  });

  /** A vault that answers `err` for every message whose text says so. */
  const refusing = (err: () => Error) =>
    vaultWith((r) =>
      r.fields.message_body?.includes('Refused') === true ? Promise.reject(err()) : vault.ingest(r),
    );

  it('[CS-6][TEN-1] emails the vault refuses never stop the ones behind them', async () => {
    const [s, other] = [await seller(), await seller()];
    const [mine, theirs] = [await s.account(), await other.account()];
    for (const hours of [5, 4, 3]) arrives({ to: mine.to, text: 'PIIMARK-Refused' }, hours);
    arrives({ to: theirs.to }, 1);
    const broken = refusing(() => new VaultError(409, 'workspace_closed'));
    expect(await run(broken)).toEqual({ ...NOTHING, stored: 1, failed: 3 });
    expect(await messages(theirs.id)).toHaveLength(1);
    expect(mailbox.uids).toHaveLength(3);
  });

  it.each<[string, () => Error]>([
    ['the vault fails', () => new VaultError(503, 'unavailable')],
    ['the vault refuses the worker', () => new VaultError(401, 'unauthorised')],
    ['the worker lacks the right', () => new VaultError(403, 'capability_missing')],
    ['the vault cannot be reached', () => new TypeError('fetch failed')],
    ['the vault does not answer', () => new DOMException('PIIMARK', 'TimeoutError')],
    ['the database shuts down', () => Object.assign(new Error('PIIMARK'), { code: '57P01' })],
    ['the database refuses', () => Object.assign(new Error('PIIMARK'), { code: 'ECONNREFUSED' })],
    ['the database went away', () => new Error('Connection terminated unexpectedly')],
  ])('[CS-6] when %s, the run stops after three', async (_what, err) => {
    const s = await seller();
    const { to } = await s.account();
    for (const hours of [5, 4, 3, 2]) arrives({ to, text: 'PIIMARK-Refused' }, hours);
    await expect(run(refusing(err))).rejects.toThrow('cannot be stored');
    expect(mailbox.uids).toHaveLength(4);
    expect(mailbox.uids.flatMap((uid) => mailbox.flags(uid))).toEqual([]);
    expect(lines.join('\n')).not.toContain('PIIMARK');
  });

  it('[CS-6] an email tried twice is stored once, and a try that failed leaves no words behind', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const mail = {
      to,
      messageId: '<PIIMARK-1@x.example>',
      files: [{ name: 'a.txt', content: Buffer.from('x') }],
    };
    arrives(mail);
    const broken: AmazonMailDeps['vault'] = {
      ingest: (r) => vault.ingest(r),
      sameSender: (r) => vault.sameSender(r),
      setExpiry: (r) => vault.setExpiry(r),
      storeMessageFile: () => Promise.reject(new Error('PIIMARK-away')),
    };
    expect(await run({ vault: broken })).toEqual({ ...NOTHING, failed: 1 });
    expect(await messages(id)).toEqual([]);
    expect(lines.join('\n')).not.toContain('PIIMARK');
    const due = async () =>
      (
        await vaultRoot.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM vault.records
            WHERE workspace_id = $1 AND NOT canary AND delete_after <= $2`,
          [s.workspaceId, clock],
        )
      ).rows[0]?.n;
    expect(await due()).toBe(1);
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    // The same email once more, as after a run that could not delete it.
    arrives(mail);
    expect(await run()).toEqual({ ...NOTHING, known: 1 });
    expect((await messages(id)).length).toBe(1);
    expect((await conversations(id))[0]).toMatchObject({ unread: '1', messages: 1 });
    expect(mailbox.uids).toEqual([]);
  });

  it('[CS-6] one run takes the oldest, up to its limit; a mailbox that is away fails the run', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    for (const hours of [3, 2, 1]) arrives({ to, text: `PIIMARK-${String(hours)}` }, hours);
    expect(await run({ perRun: 2 })).toEqual({ ...NOTHING, stored: 2 });
    expect(
      (await messages(id)).map((m) => (clock.getTime() - m.written_at.getTime()) / HOUR),
    ).toEqual([3, 2]);
    mailbox.down = true;
    await expect(run()).rejects.toBeInstanceOf(MailUnavailable);
    mailbox.down = false;
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
  });

  it('[CS-6] an email nobody could store for a week goes too, and its account is told', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    arrives({ to, files: [{ name: 'a.txt', content: Buffer.from('x') }] }, 6 * 24);
    const away = { clamd: { host: '127.0.0.1', port: 1, timeoutMs: 1_000 } };
    expect(await run(away)).toEqual({ ...NOTHING, failed: 1 });
    clock = new Date(clock.getTime() + DAY + HOUR);
    expect(await run(away)).toEqual({ ...NOTHING, refused: { given_up: 1 } });
    expect(mailbox.uids).toEqual([]);
    expect((await notices(id)).map((n) => n.type)).toEqual(['cs.amazon_message_refused']);
    // So late that its words would go at once: they are not taken in.
    arrives({ to }, 31 * 24);
    expect(await run()).toEqual({ ...NOTHING, refused: { too_old: 1 } });
    expect(await messages(id)).toEqual([]);
  });

  it('[CS-6][CS-2][DEL-1] words and files go 30 days after the last message; a new one then starts anew', async () => {
    const s = await seller();
    const { id, to } = await s.account();
    const from = buyer();
    arrives({ to, from, files: [{ name: 'a.txt', content: Buffer.from('x') }] });
    await run();
    clock = new Date(clock.getTime() + 20 * DAY);
    arrives({ to, from });
    await run();
    clock = new Date(clock.getTime() + 29 * DAY);
    await expire(s);
    expect((await messages(id)).length).toBe(2);
    clock = new Date(clock.getTime() + 2 * DAY);
    await expire(s);
    expect(await messages(id)).toEqual([]);
    expect(storedFiles(s)).toEqual([]);
    const [old] = await conversations(id);
    expect(old).toMatchObject({ unread: '0', older_deleted: false, messages: 0 });
    arrives({ to, from });
    await run();
    const now = await conversations(id);
    expect(now.map((c) => c.messages)).toEqual([0, 1]);
  });

  // The 90 days end two hours early, at the start of a day (UTC): a message of the night goes a
  // day sooner. The hour is fixed, so that the test asks the same at whatever time it runs.
  it.each([
    { time: '12:00', hour: 12, last: 89, gone: 90 },
    { time: '00:30', hour: 0.5, last: 88, gone: 89 },
  ])(
    '[CS-6][DEL-1] in a conversation that goes on, a message of $time UTC goes within 90 days, and the thread says so',
    async ({ hour, last, gone }) => {
      const s = await seller();
      const { id, to } = await s.account();
      const from = buyer();
      const start = new Date(Math.floor(clock.getTime() / DAY) * DAY + hour * HOUR);
      for (const day of [0, 25, 50, 75, last]) {
        clock = new Date(start.getTime() + day * DAY);
        arrives({ to, from });
        await run();
        await expire(s);
      }
      expect(await conversations(id)).toMatchObject([{ messages: 5, older_deleted: false }]);
      clock = new Date(start.getTime() + gone * DAY);
      await expire(s);
      expect(await conversations(id)).toMatchObject([{ messages: 4, older_deleted: true }]);
      expect((await messages(id))[0]?.written_at).toEqual(new Date(start.getTime() + 25 * DAY));
    },
  );

  it('[AT-28][AT-9][CS-6] a reply goes to the buyer’s relay address only, once, and its words stay in the vault', async () => {
    const c = await conversation();
    const r = await c.reply('PIIMARK-By Friday');
    await c.send(r.writeId);
    expect(outbox.sent.map((m) => [m.from, m.to])).toEqual([
      ['amazon-msg@omnibridge.co.uk', [c.from]],
    ]);
    expect(outbox.sent[0]?.raw).toContain('PIIMARK-By Friday');
    expect(await r.state()).toEqual({ message: 'sent', write: 'sent', code: null });
    expect(await c.row()).toEqual({ last_message_from: 'seller', waiting_since: null });
    // Its text goes with the conversation's, 30 days after this.
    expect(kept.map((k) => k.conversationId)).toContain(c.id);
    // The same job again sends nothing.
    await c.send(r.writeId);
    expect(outbox.sent).toHaveLength(1);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(lines.filter((l) => l.toLowerCase().includes('piimark'))).toEqual([]);
  });

  it('[AT-28] a reply whose record names any other address is never sent', async () => {
    const c = await conversation();
    const r = await c.reply('PIIMARK-x', { buyer_address: 'kim@example.com' });
    await c.send(r.writeId);
    expect(outbox.sent).toEqual([]);
    expect(await r.state()).toEqual({
      message: 'failed',
      write: 'failed',
      code: 'provider.rejected',
      why: 'amazon.reply_refused',
    });
  });

  it('[CS-6] a reply that may have gone ends failed and is never sent again by itself', async () => {
    const c = await conversation();
    const lost = await c.reply('PIIMARK-Lost answer');
    outbox.silent = true;
    await c.send(lost.writeId);
    outbox.silent = false;
    const unconfirmed = {
      message: 'failed',
      write: 'failed',
      code: 'provider.rejected',
      why: 'amazon.reply_unconfirmed',
    };
    expect(await lost.state()).toEqual(unconfirmed);
    // A worker died after it told the database and before it heard from the mail server.
    const dead = await c.reply('PIIMARK-Dead worker');
    await c.s.inW((ctx) => inbox.handOver(ctx, dead.writeId, clock));
    await c.send(dead.writeId);
    expect(await dead.state()).toEqual(unconfirmed);
    expect(outbox.sent).toHaveLength(1);
    expect((await c.row())?.waiting_since).not.toBeNull();
  });

  it('[CS-6] a reply waits while the mail server or the vault is away, and goes once', async () => {
    const c = await conversation();
    const r = await c.reply('PIIMARK-Later');
    const waits = { message: 'sending', write: 'pending', code: null };
    outbox.down = true;
    await c.send(r.writeId);
    expect(await r.state()).toEqual(waits);
    outbox.down = false;
    outbox.answer = '451 PIIMARK later';
    await c.send(r.writeId);
    expect(await r.state()).toEqual(waits);
    outbox.answer = undefined;
    await c.send(r.writeId, {
      vault: new VaultClient({ baseUrl: 'http://127.0.0.1:9', token: 'x' }),
    });
    expect(await r.state()).toEqual(waits);
    await c.send(r.writeId, { mail: undefined });
    expect(await r.state()).toEqual(waits);
    await c.send(r.writeId);
    expect(await r.state()).toMatchObject({ message: 'sent' });
    expect(outbox.sent).toHaveLength(1);

    const given = await c.reply('PIIMARK-Never');
    outbox.down = true;
    for (let i = 0; i < 11; i += 1) await c.send(given.writeId);
    expect(await given.state()).toEqual({
      message: 'failed',
      write: 'failed',
      code: 'provider.rejected',
      why: 'amazon.reply_not_sent',
    });
    expect(lines.filter((l) => l.toLowerCase().includes('piimark'))).toEqual([]);
  });

  it('[CS-6][DP-5] a reply whose text is deleted is not sent, and an answered buyer who writes again waits', async () => {
    const c = await conversation();
    const r = await c.reply('PIIMARK-Gone');
    await vault.setExpiry({
      workspace_id: c.s.workspaceId,
      pii_refs: [r.piiRef],
      delete_after: clock.toISOString(),
      reason: 'orphan',
    });
    clock = new Date(clock.getTime() + 1_000);
    kept.length = 0;
    await expire(c.s);
    await c.send(r.writeId);
    expect(outbox.sent).toEqual([]);
    const next = await c.reply('PIIMARK-Here');
    await c.send(next.writeId);
    clock = new Date(clock.getTime() + 60_000);
    c.writes('Thanks, one more thing');
    expect(await run()).toEqual({ ...NOTHING, stored: 1 });
    expect(await c.row()).toEqual({ last_message_from: 'buyer', waiting_since: clock });
  });

  it('[CS-6][AT-28] a test email proves the address; nobody else’s email can', async () => {
    const s = await seller();
    const [a, b] = [await s.account(), await s.account()];
    const testId = randomUUID();
    await s.inW((c) => inbox.startTest(c, a.id, testId, clock));
    const state = async (id: string) => (await s.inW((c) => inbox.messaging(c, id)))?.test?.state;
    const test = async (id: string, mail = outgoing()) => {
      const job = jobOf(s.workspaceId, 'amazon.message_test', { test_id: id });
      return amazonMessageTestHandler({ tenancy, mail, inbox, logger }).prepare({
        ...job,
        envelope: { ...job.envelope, channel_account_id: a.id },
      });
    };
    expect(await test(testId)).toEqual({ sent: true });
    const raw = outbox.sent[0]?.raw ?? '';
    expect(outbox.sent.map((m) => m.to)).toEqual([[a.to]]);
    // Somebody who knows the address, but not the id; and the id sent to another account's address.
    mailbox.deliver(Buffer.from(raw.replaceAll(testId, randomUUID())), clock);
    mailbox.deliver(Buffer.from(raw.replaceAll(a.to, b.to)), clock);
    expect(amazonTokensIn(raw)).toHaveLength(1);
    expect(await run()).toEqual({ ...NOTHING, refused: { unknown_test: 2 } });
    expect(await state(a.id)).toBe('sending');
    mailbox.deliver(Buffer.from(raw), clock);
    expect(await run()).toEqual({ ...NOTHING, tests: 1 });
    expect(await state(a.id)).toBe('arrived');
    expect(mailbox.uids).toEqual([]);
    expect(await conversations(a.id)).toEqual([]);

    // An old job of a test that ended sends nothing; one the server refuses has failed at once.
    const next = randomUUID();
    await s.inW((c) => inbox.startTest(c, a.id, next, clock));
    expect(await test(testId)).toEqual({ sent: false });
    outbox.answer = '554 no';
    expect(await test(next)).toEqual({ sent: false });
    expect(await state(a.id)).toBe('failed');
    expect(outbox.sent).toHaveLength(1);
  });
});
