import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '@omnibridge/logger';
import { createPiiPool } from '@omnibridge/pii-db';
import { PII_MARKER, startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { VaultClient, VaultError } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MessageFileStore } from './message-files.ts';
import { startTestVault, type TestVault } from './testing.ts';

const DAY = 86_400_000;
const BUYER = 'piimark-k3jx94@marketplace.amazon.co.uk';

/** T-1803: what an Amazon buyer wrote and sent, in the vault (CS-6, DP-5, DEL-1). */
describe('Amazon messages in the vault (CS-6)', () => {
  let cluster: RoleCluster;
  let vault: TestVault;
  let owner: pg.Pool;
  let clock = new Date('2026-12-01T12:00:00.000Z');
  const labelsDir = mkdtempSync(join(tmpdir(), 'ob-labels-'));
  const clients = {} as Record<'web' | 'worker' | 'deletion', VaultClient>;
  const ws = randomUUID();
  const account = randomUUID();
  const user = randomUUID();

  const ingest = async (
    conversation: string,
    more: { sender?: string; account?: string; goes?: Date; text?: string } = {},
  ) =>
    (
      await clients.worker.ingest({
        workspace_id: ws,
        kind: 'amazon_message',
        channel: 'amazon',
        channel_account_id: more.account ?? account,
        subject_type: 'conversation',
        subject_id: conversation,
        delete_after: (more.goes ?? new Date(clock.getTime() + 30 * DAY)).toISOString(),
        fields: {
          message_body: more.text ?? `${PII_MARKER}Where is it?`,
          subject: `${PII_MARKER}Question`,
          sender_address: more.sender ?? BUYER,
          file_names: JSON.stringify([`${PII_MARKER}photo.jpg`]),
        },
      })
    ).pii_ref;
  const content = Buffer.concat([Buffer.from(`${PII_MARKER}photo`), randomBytes(1_000)]);
  const store = (piiRef: string, fileId = randomUUID(), bytes: Uint8Array = content) =>
    clients.worker.storeMessageFile({ workspaceId: ws, fileId, piiRef, content: bytes });
  const read = (piiRef: string, fileId: string, workspaceId = ws) =>
    clients.web.readMessageFile({ workspaceId, fileId, piiRef, actorUserId: user });
  const dir = join(labelsDir, 'messages', ws);
  const files = () => (existsSync(dir) ? readdirSync(dir) : []);
  const failure = async (call: Promise<unknown>) => {
    const err: unknown = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    return err instanceof VaultError ? [err.status, err.code] : err;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']);
    vault = await startTestVault({
      owner: cluster.connection('vault_owner'),
      app: cluster.connection('vault_app'),
      logger: createLogger({ service: 'pii-vault', version: 'test', level: 'silent' }),
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
      labelsDir,
      now: () => clock,
    });
    for (const caller of ['web', 'worker', 'deletion'] as const)
      clients[caller] = new VaultClient({ baseUrl: vault.baseUrl, token: vault.tokens[caller] });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
  });

  afterAll(async () => {
    await vault.close();
    await owner.end();
    await cluster.container.stop();
  });

  it('[CS-6][DP-5] a file is stored encrypted, read back byte for byte, and each read is logged', async () => {
    const ref = await ingest(randomUUID());
    const id = randomUUID();
    expect(await store(ref, id)).toEqual({ stored: true });
    expect(await store(ref, id, randomBytes(10))).toEqual({ stored: false });
    const raw = readFileSync(join(dir, `${id}.bin`));
    expect(raw.includes(PII_MARKER)).toBe(false);
    expect(Buffer.from(await read(ref, id)).equals(content)).toBe(true);
    const { rows } = await owner.query<{ purpose: string; actor_user_id: string }>(
      `SELECT purpose, actor_user_id FROM vault.access_log WHERE pii_ref = $1 AND capability = 'read_full'`,
      [ref],
    );
    expect(rows).toEqual([{ purpose: 'inbox', actor_user_id: user }]);
  });

  it('[CS-6][DP-5] a conversation is read with its subject and file names, as one logged read', async () => {
    const conversation = randomUUID();
    const reader = randomUUID();
    const mine = await ingest(conversation);
    const reply = await clients.web.ingest({
      workspace_id: ws,
      kind: 'amazon_message',
      channel: 'amazon',
      channel_account_id: account,
      subject_type: 'conversation',
      subject_id: conversation,
      delete_after: new Date(clock.getTime() + 30 * DAY).toISOString(),
      fields: { message_body: `${PII_MARKER}Friday`, buyer_address: BUYER },
    });
    const elsewhere = await ingest(randomUUID());
    const { messages } = await clients.web.readConversation({
      workspaceId: ws,
      conversationId: conversation,
      piiRefs: [mine, reply.pii_ref, elsewhere],
      actorUserId: reader,
    });
    expect(new Map(messages.map((m) => [m.pii_ref, m]))).toEqual(
      new Map([
        [
          mine,
          {
            pii_ref: mine,
            text: `${PII_MARKER}Where is it?`,
            subject: `${PII_MARKER}Question`,
            file_names: [`${PII_MARKER}photo.jpg`],
          },
        ],
        [reply.pii_ref, { pii_ref: reply.pii_ref, text: `${PII_MARKER}Friday` }],
      ]),
    );
    const { rows } = await owner.query<{ n: string }>(
      `SELECT result_count AS n FROM vault.access_log WHERE actor_user_id = $1`,
      [reader],
    );
    expect(rows).toEqual([{ n: '2' }]);
  });

  it('[CS-6][TEN-1] a file belongs to a message that is here, in one workspace, and only web hands it out', async () => {
    const ref = await ingest(randomUUID());
    const other = await ingest(randomUUID());
    const id = randomUUID();
    await store(ref, id);
    expect(await failure(store(randomUUID()))).toEqual([404, 'not_found']);
    expect(await failure(read(other, id))).toEqual([404, 'not_found']);
    expect(await failure(read(ref, id, randomUUID()))).toEqual([404, 'not_found']);
    const asked = { workspaceId: ws, fileId: id, piiRef: ref, actorUserId: user };
    expect(await failure(clients.worker.readMessageFile(asked))).toEqual([
      403,
      'capability_missing',
    ]);
    expect(await failure(clients.deletion.readMessageFile(asked))).toEqual([
      403,
      'capability_missing',
    ]);
    expect(
      await failure(
        clients.web.storeMessageFile({ workspaceId: ws, fileId: id, piiRef: ref, content }),
      ),
    ).toEqual([403, 'capability_missing']);
    expect(await failure(store(ref, randomUUID(), Buffer.alloc(10 * 1024 * 1024 + 1)))).toEqual([
      422,
      'validation_failed',
    ]);
    expect(await store(ref, randomUUID(), Buffer.alloc(10 * 1024 * 1024))).toEqual({
      stored: true,
    });
  });

  it('[DEL-1][CS-2] a file goes in the run that deletes its message, whatever the trigger', async () => {
    const [soon, erased, stays] = [
      await ingest(randomUUID(), { goes: new Date(clock.getTime() + DAY) }),
      await ingest(randomUUID()),
      await ingest(randomUUID()),
    ];
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    await store(soon, ids[0]);
    await store(erased, ids[1]);
    await store(stays, ids[2]);
    clock = new Date(clock.getTime() + 2 * DAY);
    await clients.deletion.delete({
      workspace_id: ws,
      run_id: randomUUID(),
      trigger: 'expiry',
      scope: { type: 'expiry' },
    });
    expect(files()).not.toContain(`${ids[0]}.bin`);
    expect(files()).toContain(`${ids[1]}.bin`);
    await clients.deletion.delete({
      workspace_id: ws,
      run_id: randomUUID(),
      trigger: 'erasure',
      scope: { type: 'refs', pii_refs: [erased] },
    });
    expect(files()).not.toContain(`${ids[1]}.bin`);
    expect(files()).toContain(`${ids[2]}.bin`);
  });

  it('[DEL-1] what a failed run left behind goes: a row without its message, a file without its row', async () => {
    const ref = await ingest(randomUUID());
    const id = randomUUID();
    await store(ref, id);
    await owner.query('DELETE FROM vault.record_fields WHERE pii_ref = $1', [ref]);
    await owner.query('DELETE FROM vault.blind_index WHERE pii_ref = $1', [ref]);
    await owner.query('DELETE FROM vault.records WHERE pii_ref = $1', [ref]);
    await clients.deletion.delete({
      workspace_id: ws,
      run_id: randomUUID(),
      trigger: 'expiry',
      scope: { type: 'expiry' },
    });
    expect(files()).not.toContain(`${id}.bin`);

    mkdirSync(dir, { recursive: true });
    const stray = join(dir, `${randomUUID()}.bin`);
    const fresh = join(dir, `${randomUUID()}.bin`);
    writeFileSync(stray, 'x');
    writeFileSync(fresh, 'x');
    const old = new Date(clock.getTime() - 2 * 3_600_000);
    utimesSync(stray, old, old);
    utimesSync(fresh, clock, clock);
    const pool = createPiiPool({ ...cluster.connection('vault_app'), max: 1 }, () => undefined);
    const sweeper = new MessageFileStore({
      pool,
      dir: join(labelsDir, 'messages'),
      vault: { withDataKey: () => Promise.reject(new Error('not used')) },
      now: () => clock,
    });
    await sweeper.sweepOrphans();
    await pool.end();
    expect([existsSync(stray), existsSync(fresh)]).toEqual([false, true]);
  });

  it('[CS-6][TEN-1] an address finds its conversations on one account, for the worker only', async () => {
    const [first, second, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    const sender = 'piimark-same@marketplace.amazon.co.uk';
    const neighbour = randomUUID();
    await ingest(first, { sender });
    await ingest(second, { sender: sender.toUpperCase() });
    await ingest(elsewhere, { sender, account: neighbour });
    const ask = { workspace_id: ws, channel_account_id: account, address: sender };
    expect(await clients.worker.sameSender(ask)).toEqual({ subject_ids: [second, first] });
    expect(await clients.worker.sameSender({ ...ask, channel_account_id: neighbour })).toEqual({
      subject_ids: [elsewhere],
    });
    expect(await clients.worker.sameSender({ ...ask, workspace_id: randomUUID() })).toEqual({
      subject_ids: [],
    });
    expect(await failure(clients.web.sameSender(ask))).toEqual([403, 'capability_missing']);
  });

  it('[DEL-4][DP-5] an erasure by address finds the whole conversation, and a list shows two characters', async () => {
    const conversation = randomUUID();
    const sender = 'piimark-erase@marketplace.amazon.co.uk';
    const ref = await ingest(conversation, { sender, text: `${PII_MARKER}${'x'.repeat(19_000)}` });
    const reply = (
      await clients.web.ingest({
        workspace_id: ws,
        kind: 'amazon_message',
        channel: 'amazon',
        channel_account_id: account,
        subject_type: 'conversation',
        subject_id: conversation,
        fields: { message_body: `${PII_MARKER}Sorry` },
      })
    ).pii_ref;
    const found = await clients.web.search({
      workspaceId: ws,
      purpose: 'erasure',
      query: { email: sender },
    });
    expect(found.matches.map((m) => m.pii_ref).sort()).toEqual([ref, reply].sort());
    expect((await clients.web.mask(ws, [ref])).records[0]?.fields).toEqual({
      message_body: '***',
      subject: '***',
      sender_address: 'p***e',
      file_names: '***',
    });
    // A long text is for an Amazon message only.
    expect(
      await failure(
        clients.worker.ingest({
          workspace_id: ws,
          kind: 'ebay_message',
          subject_type: 'conversation',
          subject_id: conversation,
          fields: { message_body: 'x'.repeat(4_001) },
        }),
      ),
    ).toEqual([422, 'validation_failed']);
  });
});
