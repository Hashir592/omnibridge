import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AmazonReviewRepository,
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  migrateMain,
  NotificationRepository,
  Tenancy,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import type { JobDefinition, SendInput } from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { amazonWatchHandler } from './amazon-watch.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const DAY = 86_400_000;
const T0 = new Date('2026-11-21T03:15:00.000Z');

/**
 * T-1801 (AMZ-12, AMZ-13, AT-11, ADR-104 6): the hourly Amazon watch. A revoked account starts
 * its 10-day clock within the hour of being marked; Disconnect starts the same clock; admins are
 * warned on days 1, 5 and 9; on day 10 the one deletion service deletes the account's buyer
 * records, the account is archived, and its data goes from db-main (what goes and what stays per
 * store is packages/db/src/account-deletion.int.test.ts); re-authorising before then stops it.
 */
describe('Amazon revocation and deletion (AMZ-12, AMZ-13, AT-11)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let amazon: AmazonAccountRepository;
  let notifier: Notifier;
  let company = '';
  let clock = T0;
  const A = randomUUID();
  const sent: { type: string; key: string; account?: string; payload: unknown }[] = [];
  /** Raised notices: type and params, with the account they are about. */
  const raised: [string, Record<string, unknown>, string][] = [];
  /** The listings the stock engine was told had ended. */
  const endedListings: string[] = [];
  const queue = {
    send: <P>(def: JobDefinition, input: SendInput<P>) => {
      sent.push({
        type: def.type,
        key: input.idempotencyKey,
        ...(input.channelAccountId === undefined ? {} : { account: input.channelAccountId }),
        payload: input.payload,
      });
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);
  const watch = () =>
    inA((ctx) =>
      amazonWatchHandler({
        amazon,
        accounts: new ChannelAccountRepository(db.db),
        listings: new CatalogueRepository(db.db),
        stock: {
          onListingsEnded: (_ctx, ids) => {
            endedListings.push(...ids);
            return Promise.resolve();
          },
        },
        audit: new AuditLog(db.db),
        notifier,
        queue,
        logger,
        now: () => clock,
      })({
        jobId: randomUUID(),
        ctx,
        envelope: {
          workspace_id: A,
          idempotency_key: randomUUID(),
          attempt: 1,
          type: 'amazon.watch',
          payload: {},
        },
        payload: {},
        attempt: 1,
        progress: () => Promise.resolve(),
      }),
    );

  /** A connected, confirmed Amazon account with its token stored. */
  const connect = async () => {
    const id = await inA((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'amazon',
        displayName: 'Amazon UK',
      }),
    );
    await inA((c) =>
      credentials.replace(c, id, 'amazon', new Secret(`${TOKEN_MARKER}${randomUUID()}`)),
    );
    const seller = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
    const account = { channelAccountId: id, companyId: company, sellingPartnerId: seller };
    await inA((c) => amazon.authorise(c, account, T0));
    await inA((c) => amazon.confirm(c, id, T0, T0));
    return { id, account };
  };
  const revoke = (id: string, at: Date) =>
    inA((c) => connections.recordAuthFailure(c, id, at, { revoked: true }));
  const state = (id: string) => inA((c) => amazon.get(c, id, clock));
  const tokens = (id: string) =>
    inA((c) => credentials.read(c, id, 'amazon')).then((t) => (t === undefined ? 0 : 1));
  /** What the watch did about this account only (the workspace holds the other tests' too). */
  const notices = (id: string) =>
    raised.filter(([, , record]) => record === id).map(([type, params]) => [type, params]);
  /** Every job but the daily reports, which have their own test ([HLT-1][CS-4]). */
  const jobs = (id: string) => sent.filter((s) => s.account === id && s.type !== 'amazon.report');
  const reports = (id: string) =>
    sent.filter((s) => s.account === id && s.type === 'amazon.report').map((s) => s.key);
  /** A live listing of the account. */
  const listing = async (id: string) => {
    const listingId = randomUUID();
    await inA((c) =>
      withTenantTransaction(db.db, c, (trx) =>
        trx
          .insertInto('app.listings')
          .values({
            workspace_id: A,
            id: listingId,
            channel_account_id: id,
            provider: 'amazon',
            origin: 'amazon',
            external_sku: `SKU-${listingId}`,
            external_id: `ASIN-${listingId}`,
            title: 'A synthetic product',
            discovered_at: T0,
            last_seen_at: T0,
            updated_at: T0,
          })
          .execute(),
      ),
    );
    return listingId;
  };
  /** Whether the account is archived, its listings left, and who removed it (AUD-1). */
  const archive = (id: string) =>
    inA(async (c) => ({
      archived: (await new ChannelAccountRepository(db.db).list(c)).find((x) => x.id === id)
        ?.archived,
      listings: await withTenantTransaction(db.db, c, (trx) =>
        trx.selectFrom('app.listings').select('id').where('channel_account_id', '=', id).execute(),
      ),
      removedBy: (
        await new AuditLog(db.db).list(c, { action: 'connection.removed' }, { limit: 50 })
      ).items
        .filter((e) => e.entityId === id)
        .map((e) => [e.actorKind, e.before]),
    }));
  /** Whether the platform admins' notice for this account is still open. */
  const platformOpen = async (id: string) => {
    const root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    try {
      const { rows } = await root.query<{ open: boolean }>(
        `SELECT resolved_at IS NULL AS open FROM app.platform_notifications
          WHERE type = 'platform.amazon_reauth_needed' AND record_id = $1`,
        [id],
      );
      return rows.map((r) => r.open);
    } finally {
      await root.end();
    }
  };
  const at = (days: number, hours = 0) => new Date(T0.getTime() + days * DAY + hours * 3_600_000);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    connections = new ConnectionRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({
        keyring: parseKeyring('secrets', generateKekLine(1)),
        logger,
        environment: 'mock',
      }),
    );
    notifier = new Notifier({
      store: new NotificationRepository(db.db),
      now: () => clock,
      onRaised: (_ctx, raise) => {
        raised.push([raise.type.code, raise.params, raise.record.id]);
        return Promise.resolve();
      },
    });
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Amazon watch test' }),
    );
    company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Amz Ltd',
        tradingName: 'Amz',
        registeredAddress: address,
      }),
    );
  });

  beforeEach(() => {
    sent.length = 0;
    raised.length = 0;
    endedListings.length = 0;
    clock = T0;
  });

  afterAll(async () => {
    await db.destroy();
    await cluster.container.stop();
  });

  it('[AT-11][AMZ-12][AMZ-13][DEL-1] a revoked account is marked within the hour, warned on days 1, 5 and 9, and archived with its data deleted on day 10', async () => {
    const { id } = await connect();
    const live = await listing(id);
    const marked = at(0, 0.25);
    await revoke(id, marked);
    // Within the hour: the clock starts at the marking, and platform admins are told (AMZ-12).
    clock = at(0, 1);
    await watch();
    expect((await state(id))?.deletion).toEqual({
      cause: 'revoked',
      startedAt: marked,
      deletedAt: null,
    });
    expect(notices(id)).toEqual([['platform.amazon_reauth_needed', {}]]);
    expect(await platformOpen(id)).toEqual([true]);
    raised.length = 0;
    // Nothing more until day 1; each warning goes once, however often the watch runs.
    clock = at(0, 23);
    await watch();
    expect(notices(id)).toEqual([]);
    for (const day of [1, 5, 9]) {
      clock = new Date(marked.getTime() + day * DAY + 3_600_000);
      await watch();
      await watch();
      expect(notices(id)).toEqual([['channel.deletion_scheduled', { day, days_left: 10 - day }]]);
      raised.length = 0;
    }
    expect(jobs(id)).toEqual([]);
    expect(await tokens(id)).toBe(1);
    expect(await archive(id)).toEqual({
      archived: false,
      listings: [{ id: live }],
      removedBy: [],
    });

    // Day 10: one amazon_revocation deletion of the account's buyer records, keyed by the
    // clock, so a second watch queues nothing new; the token and the seller ID go with it.
    clock = new Date(marked.getTime() + 10 * DAY + 60_000);
    await watch();
    await watch();
    expect(jobs(id)).toEqual([
      {
        type: 'pii.delete',
        key: `amazon_revocation:${id}:${String(marked.getTime())}`,
        account: id,
        payload: {
          trigger: 'amazon_revocation',
          scope: { type: 'channel_account', channel_account_id: id },
        },
      },
    ]);
    const after = await state(id);
    expect(after?.deletion).toEqual({ cause: 'revoked', startedAt: marked, deletedAt: clock });
    expect(after?.sellingPartnerId).toBeNull();
    expect(await tokens(id)).toBe(0);
    expect(notices(id)).toEqual([]);
    // Nothing is left to re-authorise: the platform admins' notice goes with the data.
    expect(await platformOpen(id)).toEqual([false]);
    // Archived like Disconnect, once and by the system: its listings end in the stock engine
    // before they go.
    expect(endedListings).toEqual([live]);
    expect(await archive(id)).toEqual({
      archived: true,
      listings: [],
      removedBy: [
        ['system', { provider: 'amazon', company_id: company, display_name: 'Amazon UK' }],
      ],
    });
  });

  it('[AT-11][AMZ-8][AMZ-13] re-authorising before day 10 stops the clock: no more warnings, nothing deleted', async () => {
    const { id, account } = await connect();
    await revoke(id, T0);
    clock = at(0, 1);
    await watch();
    clock = at(1, 1);
    await watch();
    expect(notices(id).map(([type]) => type)).toEqual([
      'platform.amazon_reauth_needed',
      'channel.deletion_scheduled',
    ]);
    raised.length = 0;
    // The seller authorises again on day 3 (the web return does this, then its first call).
    clock = at(3);
    await inA((c) => amazon.authorise(c, account, clock));
    await inA((c) => connections.recordSuccess(c, id, clock, { tokenRefreshed: true }));
    for (const day of [5, 9, 10, 11]) {
      clock = at(day, 1);
      await watch();
    }
    expect((await state(id))?.deletion).toBeNull();
    expect((await state(id))?.sellingPartnerId).toBe(account.sellingPartnerId);
    expect(notices(id)).toEqual([]);
    // Nothing deleted; idle since day 3, the account only gets its weekly keepalive (AMZ-11).
    expect(new Set(jobs(id).map((s) => s.type))).toEqual(new Set(['amazon.keepalive']));
    expect(await tokens(id)).toBe(1);
  });

  it('[AMZ-13][ADR-104 6] Disconnect starts the same clock; revoking it later does not move day 10', async () => {
    const { id } = await connect();
    const disconnected = at(0, 2);
    expect(await inA((c) => amazon.startDeletion(c, id, 'disconnected', disconnected))).toBe(true);
    await revoke(id, at(2));
    clock = at(2, 1);
    await watch();
    expect((await state(id))?.deletion).toEqual({
      cause: 'disconnected',
      startedAt: disconnected,
      deletedAt: null,
    });
    // Disconnected by an admin: no platform alert, only the warnings and the day-10 deletion.
    expect(notices(id).map(([type]) => type)).toEqual(['channel.deletion_scheduled']);
    clock = new Date(disconnected.getTime() + 10 * DAY);
    await watch();
    expect(jobs(id).map((s) => [s.type, s.key])).toEqual([
      ['pii.delete', `amazon_revocation:${id}:${String(disconnected.getTime())}`],
    ]);
    // A second Disconnect after the deletion starts nothing.
    expect(await inA((c) => amazon.startDeletion(c, id, 'disconnected', clock))).toBe(false);
  });

  it('[AMZ-11][AMZ-12] an account in use: a keepalive after 7 idle days, once a week; the 330-day warning until it is authorised again', async () => {
    const { id, account } = await connect();
    await inA((c) => connections.recordSuccess(c, id, T0));
    clock = at(6, 23);
    await watch();
    expect(jobs(id)).toEqual([]);
    clock = at(7);
    await watch();
    clock = at(7, 5);
    await watch();
    // The same key both times: the queue keeps one job.
    expect(new Set(jobs(id).map((s) => `${s.type} ${s.key}`)).size).toBe(1);
    expect(jobs(id).map((s) => s.type)).toEqual(['amazon.keepalive', 'amazon.keepalive']);
    // A call succeeded: nothing for another 7 days.
    await inA((c) => connections.recordSuccess(c, id, clock));
    sent.length = 0;
    clock = at(13);
    await watch();
    expect(jobs(id)).toEqual([]);

    expect(notices(id)).toEqual([]);
    clock = at(330);
    await inA((c) => connections.recordSuccess(c, id, clock));
    await watch();
    await watch();
    expect(notices(id)).toEqual([
      ['channel.auth_expiring', {}],
      ['channel.auth_expiring', {}],
    ]);
    const open = await inA((c) =>
      withTenantTransaction(db.db, c, (trx) =>
        trx
          .selectFrom('app.notifications')
          .select(['version', 'resolved_at'])
          .where('type', '=', 'channel.auth_expiring')
          .where('record_id', '=', id)
          .execute(),
      ),
    );
    // One notice, raised once: the second watch changed nothing an admin would see again.
    expect(open).toEqual([{ version: '1', resolved_at: null }]);
    raised.length = 0;
    await inA((c) => amazon.authorise(c, account, clock));
    clock = at(331);
    await watch();
    expect(notices(id)).toEqual([]);
  });

  it('[CS-5] review requests are queued once a London day, and only while they are switched on', async () => {
    const { id, account } = await connect();
    const asked = () =>
      sent.filter((s) => s.account === id && s.type === 'amazon.review_requests').map((s) => s.key);
    const turn = (enabled: boolean) =>
      inA((c) =>
        new AmazonReviewRepository(db.db).put(c, account, { enabled, excludedSkus: [] }, clock),
      );
    clock = at(1);
    await watch();
    expect(asked()).toEqual([]);
    await turn(true);
    await watch();
    clock = at(1, 5);
    await watch();
    const key = `amazon.review_requests:${id}:2026-11-22`;
    expect(asked()).toEqual([key, key]);
    await turn(false);
    await watch();
    expect(asked()).toHaveLength(2);
  });

  it('[HLT-1][CS-4] each daily report is asked for once a London day, and never for an account that is unconfirmed, revoked or disconnected', async () => {
    const { id, account } = await connect();
    clock = at(1);
    await watch();
    clock = at(1, 5);
    await watch();
    // The same keys both times: the queue keeps one job of each.
    const day = (d: string) => [
      `amazon.report:health:${id}:${d}`,
      `amazon.report:feedback:${id}:${d}`,
      `amazon.report:returns:${id}:${d}`,
    ];
    expect(reports(id)).toEqual([...day('2026-11-22'), ...day('2026-11-22')]);
    expect(sent.filter((s) => s.account === id).map((s) => s.payload)).toContainEqual({
      report: 'health',
    });
    sent.length = 0;
    // Authorised again, not yet confirmed: nothing until the first call has proved it (AMZ-6).
    await inA((c) => amazon.authorise(c, account, clock));
    clock = at(2);
    await watch();
    expect(reports(id)).toEqual([]);
    await inA((c) => amazon.confirm(c, id, clock, at(1, 5)));
    await watch();
    expect(reports(id)).toEqual(day('2026-11-23'));
    sent.length = 0;
    await revoke(id, clock);
    clock = at(3);
    await watch();
    clock = at(4);
    await watch();
    expect(reports(id)).toEqual([]);
    const other = await connect();
    await inA((c) => amazon.startDeletion(c, other.id, 'disconnected', clock));
    await watch();
    expect(reports(other.id)).toEqual([]);
  });
});
