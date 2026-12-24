import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDefaultHighWaterMark, Readable } from 'node:stream';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  MembershipRepository,
  migrateMain,
  OrderIngest,
  Tenancy,
  UserRepository,
  WebsiteConnectionRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { orderIngestStream } from '@omnibridge/order-ingest';
import {
  PII_MARKER,
  scanDatabaseForMarkers,
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  type RoleCluster,
} from '@omnibridge/testkit';
import { VaultClient } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestVault, type TestVault } from '../../pii-vault/src/testing.ts';
import { buildWebApp } from './app.ts';

const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const APP = 'https://app.example.test';

/**
 * Website calls (T-1101: WEB-2, WEB-3, AT-14, OPS-12, ADR-054 FA-04): signed with the connection's
 * key and secret, refused when the signature, key or timestamp is wrong, answered once per
 * idempotency key, and stored in the request with the buyer's details in pii-vault first.
 */
describe('website calls, signed and idempotent (T-1101)', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let vaultRoot: pg.Pool;
  let tenancy: Tenancy;
  let vault: TestVault;
  let web: VaultClient;
  const logs: string[] = [];
  const logger = createLogger({
    service: 'web',
    version: 'test',
    destination: { write: (line: string) => (logs.push(line), true) },
  });
  const A = randomUUID();
  const admin = randomUUID();
  let company = '';
  let connection = '';
  let keys = { inbound_api_key: '', signing_secret: '' };
  const keyring = parseKeyring('secrets', generateKekLine(1));
  /** Orders whose buyer deletion ingest asked for (DEL-1). */
  const cancelled: string[] = [];
  /** Accounts whose products were reconciled after a push (INV-7, FA-16). */
  const reconciled: string[] = [];

  const app = () => {
    const ingest = new OrderIngest(db.db, {
      catalogue: new CatalogueRepository(db.db),
      ports: {
        cancelPii: (...[, input]) => {
          cancelled.push(input.orderId);
          return Promise.resolve();
        },
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: () => Promise.resolve(),
      },
    });
    return buildWebApp({
      logger,
      version: 'test',
      checks,
      tenancy,
      ...stubAuth({ OB_ENV: 'test' }),
      modules: new WorkspaceRepository(db.db),
      website: {
        connections: new WebsiteConnectionRepository(db.db),
        accounts: new ChannelAccountRepository(db.db),
        view: new ConnectionRepository(db.db, { environment: 'mock' }),
        credentials: new AccountCredentials(db.db, new CredentialRepository({ keyring, logger })),
        audit: new AuditLog(db.db),
        tenancy,
        appOrigin: APP,
        ingest: {
          steps: orderIngestStream({ tenancy, ingest, vault: web, logger, corrections: 'ingest' }),
          orders: ingest,
        },
        products: {
          listings: new CatalogueRepository(db.db),
          mapped: () => Promise.resolve(),
          reconcile: (...[, account]) => {
            reconciled.push(account);
            return Promise.resolve();
          },
        },
        logger,
      },
    });
  };
  const moduleOn = (on: boolean) =>
    root.query(`SELECT app.workspace_set_module($1, 'website_connector', $2)`, [A, on]);

  const order = (externalOrderId: string, over: Record<string, unknown> = {}) => ({
    externalOrderId,
    status: 'paid',
    currency: 'GBP',
    placedAt: '2026-11-20T09:00:00Z',
    updatedAt: '2026-11-20T09:05:00Z',
    paidAt: '2026-11-20T09:01:00Z',
    lines: [
      {
        externalLineId: 'L1',
        externalSku: 'SKU-1',
        title: 'Mug',
        quantity: 2,
        unitPriceGross: 650,
      },
    ],
    shippingGross: 399,
    discountGross: 0,
    buyer: { name: `${PII_MARKER}Web Buyer`, email: `${PII_MARKER}buyer@example.test` },
    shippingAddress: {
      name: `${PII_MARKER}Web Buyer`,
      line1: `${PII_MARKER}1 Shop Street`,
      city: 'Testville',
      postcode: 'TE1 1ST',
      country: 'GB',
    },
    ...over,
  });

  /** One website call, signed as WEB-2 says, with what is wrong in it set by `bad`. */
  const send = async (
    path: string,
    body: unknown,
    options: {
      key?: string;
      secret?: string;
      /** Seconds the timestamp is off, from the moment the call is signed. */
      skew?: number;
      idempotency?: string;
      tamper?: boolean;
      to?: string;
      /** Signed for this path, sent to `path` (a replay on another route or order). */
      signedPath?: string;
      /** Signed with this Idempotency-Key, sent with another. */
      signedKey?: string;
    } = {},
  ) => {
    const raw = JSON.stringify(body);
    const at = Math.floor(Date.now() / 1000) + (options.skew ?? 0);
    const url = `/api/v1/website/${options.to ?? connection}${path}`;
    const key = options.idempotency ?? randomUUID();
    // WEB-2 (ADR-098): METHOD, path, timestamp, Idempotency-Key and the raw body, one per line.
    const signature = createHmac('sha256', options.secret ?? keys.signing_secret)
      .update(
        [
          'POST',
          options.signedPath === undefined
            ? url
            : `/api/v1/website/${options.to ?? connection}${options.signedPath}`,
          String(at),
          options.signedKey ?? key,
          raw,
        ].join('\n'),
      )
      .digest('hex');
    const res = await app().inject({
      method: 'POST',
      url,
      headers: {
        authorization: `Bearer ${options.key ?? keys.inbound_api_key}`,
        'x-ob-timestamp': String(at),
        'x-ob-signature': signature,
        'idempotency-key': key,
        'content-type': 'application/json',
      },
      payload: options.tamper === true ? raw.replace('Mug', 'Jug') : raw,
    });
    return {
      status: res.statusCode,
      body: res.body,
      json: () => res.json<Record<string, unknown>>(),
    };
  };
  const push = (body: unknown, options: Parameters<typeof send>[2] = {}) =>
    send('/orders', body, options);
  const stored = async (externalOrderId: string) =>
    (
      await root.query<{ id: string; pii_ref: string | null }>(
        'SELECT id, pii_ref FROM app.orders WHERE external_order_id = $1',
        [externalOrderId],
      )
    ).rows;
  const records = async (externalOrderId: string) =>
    (
      await vaultRoot.query<{ pii_ref: string }>(
        'SELECT pii_ref FROM vault.records WHERE workspace_id = $1 AND subject_id = $2',
        [A, `${connection}:${externalOrderId}`],
      )
    ).rows;

  beforeAll(async () => {
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    db = createMainDb({ ...main.connection('ob_app'), max: 4 });
    root = new pg.Pool({ connectionString: main.container.getConnectionUri(), max: 2 });
    vaultRoot = new pg.Pool({ connectionString: pii.container.getConnectionUri(), max: 2 });
    tenancy = new Tenancy(db.db);
    vault = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
    });
    web = new VaultClient({ baseUrl: vault.baseUrl, token: vault.tokens.web });
    await tenancy.run({ workspaceId: A, companyIds: [], userId: admin }, async (c) => {
      await new WorkspaceRepository(db.db).create(c, { name: 'Web' });
      await new UserRepository(db.db).create(c, {
        id: admin,
        email: `${admin}@example.test`,
        name: 'U',
      });
      await new MembershipRepository(db.db).add(c, { userId: admin, role: 'admin' });
    });
    company = await tenancy.runWorkspace({ workspaceId: A }, (c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'A Ltd',
        tradingName: 'A',
        registeredAddress: { line1: '1 Road', city: 'Town', postcode: 'TE1 1ST' },
      }),
    );
    await moduleOn(true);
    const res = await app().inject({
      method: 'POST',
      url: '/api/connections/website',
      headers: sessionHeaders({ workspaceId: A, userId: admin, sessionId: 's-admin' }),
      payload: {
        company_id: company,
        display_name: 'Shop',
        base_url: 'https://shop.example.test',
        outbound_api_key: 'outbound-key-for-the-shop-0001',
      },
    });
    const made = res.json<{ connection: { id: string }; keys: typeof keys }>();
    connection = made.connection.id;
    keys = made.keys;
  }, 300_000);

  afterAll(async () => {
    await vault.close();
    await db.destroy();
    await Promise.all([root.end(), vaultRoot.end()]);
    await Promise.all([main.container.stop(), pii.container.stop()]);
  });

  it('[AT-14][WEB-2][OPS-12] a signed push stores the order; a wrong key, signature or a timestamp over 5 minutes off is refused', async () => {
    const tag = randomUUID().slice(0, 8);
    const ok = await push(order(`W-OK-${tag}`));
    expect(ok.status).toBe(201);
    const id = ok.json().omnibridgeOrderId;
    expect((await stored(`W-OK-${tag}`)).map((r) => r.id)).toEqual([id]);
    const refused: [string, Parameters<typeof send>[2]][] = [
      ['wrong key', { key: `obw_${'x'.repeat(43)}` }],
      ['wrong secret', { secret: `obs_${'y'.repeat(43)}` }],
      ['too old', { skew: -310 }],
      ['too far ahead', { skew: 310 }],
      ['body changed after signing', { tamper: true }],
    ];
    for (const [why, options] of refused) {
      const externalOrderId = `W-BAD-${tag}-${why.replaceAll(' ', '-')}`;
      expect((await push(order(externalOrderId), options)).status, why).toBe(401);
      expect(await stored(externalOrderId), why).toEqual([]);
    }
    // A connection that is not there is not there.
    expect((await push(order(`W-NONE-${tag}`), { to: randomUUID() })).status).toBe(404);
    // Four minutes off is inside the window.
    expect((await push(order(`W-EDGE-${tag}`), { skew: -240 })).status).toBe(201);
  });

  it('[WEB-2][OPS-10] a website call over 512 KB is refused with 413 before more than 512 KB is read (S5-20261204-01)', async () => {
    const LIMIT = 512 * 1024;
    const CHUNK = 16 * 1024;
    /** About 2 MB, handed out one 16 KB chunk at a time, counting what was taken. */
    const counting = () => {
      const stream = Object.assign(
        new Readable({
          highWaterMark: CHUNK,
          read() {
            if (stream.taken >= 2 * 1024 * 1024) {
              this.push(null);
              return;
            }
            stream.taken += CHUNK;
            this.push(Buffer.alloc(CHUNK, 0x61));
          },
        }),
        { taken: 0 },
      );
      return stream;
    };
    const big = async (options: { length: boolean; to?: string; key?: boolean }) => {
      const payload = counting();
      const res = await app().inject({
        method: 'POST',
        url: `/api/v1/website/${options.to ?? connection}/orders`,
        headers: {
          ...(options.key === false
            ? {}
            : {
                authorization: `Bearer ${keys.inbound_api_key}`,
                'x-ob-timestamp': String(Math.floor(Date.now() / 1000)),
                'x-ob-signature': 'f'.repeat(64),
                'idempotency-key': randomUUID(),
              }),
          'content-type': 'application/json',
          ...(options.length ? { 'content-length': String(2 * 1024 * 1024) } : {}),
        },
        payload,
      });
      return {
        status: res.statusCode,
        code: res.json<{ code?: string }>().code,
        connection: res.headers.connection,
        taken: payload.taken,
      };
    };
    // A declared length over the limit is refused at once: next to nothing is read.
    const declared = await big({ length: true });
    expect(declared).toMatchObject({
      status: 413,
      code: 'payload_too_large',
      connection: 'close',
    });
    expect(declared.taken).toBeLessThanOrEqual(2 * CHUNK);
    // No declared length: reading stops at the first chunk past 512 KB. The source is also drawn on
    // by the two stream buffers between it and the hook, at Node's default size (16 KB before
    // Node 22, 64 KB since), never further.
    const BUFFERS = 2 * Math.max(CHUNK, getDefaultHighWaterMark(false));
    const streamed = await big({ length: false });
    expect(streamed).toMatchObject({ status: 413, code: 'payload_too_large' });
    expect(streamed.taken).toBeLessThanOrEqual(LIMIT + CHUNK + BUFFERS);
    // The same for a connection that is not there, called with no key.
    const unknown = await big({ length: false, to: randomUUID(), key: false });
    expect(unknown).toMatchObject({ status: 413, code: 'payload_too_large' });
    expect(unknown.taken).toBeLessThanOrEqual(LIMIT + CHUNK + BUFFERS);
  });

  it("[WEB-2] a signed call sent to another order's path is refused (401)", async () => {
    const tag = randomUUID().slice(0, 8);
    for (const ref of [`W-P1-${tag}`, `W-P2-${tag}`]) {
      expect((await push(order(ref))).status).toBe(201);
    }
    const cancel = { cancelledAt: '2026-11-20T10:00:00Z' };
    // Signed to cancel the first order, sent to cancel the second: refused, nothing changes.
    const moved = await send(`/orders/W-P2-${tag}/cancel`, cancel, {
      signedPath: `/orders/W-P1-${tag}/cancel`,
    });
    expect(moved.status).toBe(401);
    // Signed for a cancel, sent as a refund of the same order: refused too.
    const route = await send(`/orders/W-P1-${tag}/refunds`, cancel, {
      signedPath: `/orders/W-P1-${tag}/cancel`,
    });
    expect(route.status).toBe(401);
    expect(cancelled).not.toContain((await stored(`W-P2-${tag}`))[0]?.id);
    // Signed for the path it is sent to, it goes through.
    expect((await send(`/orders/W-P2-${tag}/cancel`, cancel)).status).toBe(200);
  });

  it('[WEB-2] a signed call with another Idempotency-Key is refused (401)', async () => {
    const tag = randomUUID().slice(0, 8);
    const refused = await push(order(`W-K-${tag}`), {
      idempotency: randomUUID(),
      signedKey: randomUUID(),
    });
    expect(refused.status).toBe(401);
    expect(await stored(`W-K-${tag}`)).toEqual([]);
  });

  it('[AT-14][WEB-2] the same idempotency key gives the same answer and stores nothing twice; with another body it is 409', async () => {
    const tag = randomUUID().slice(0, 8);
    const key = `IDEM-${tag}`;
    const body = order(`W-IDEM-${tag}`);
    const first = await push(body, { idempotency: key });
    const again = await push(body, { idempotency: key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(first.status);
    expect(again.json()).toEqual(first.json());
    expect(await stored(`W-IDEM-${tag}`)).toHaveLength(1);
    expect(await records(`W-IDEM-${tag}`)).toHaveLength(1);
    // Another key for the same order is an update: 200, the same ID.
    const update = await push({ ...body, updatedAt: '2026-11-20T09:10:00Z' });
    expect(update.status).toBe(200);
    expect(update.json()).toEqual(first.json());
    // The same key with another body is a conflict, and changes nothing.
    const other = await push({ ...body, shippingGross: 0 }, { idempotency: key });
    expect(other.status).toBe(409);
    const { rows } = await root.query<{ shipping_pence: string }>(
      'SELECT shipping_pence FROM app.orders WHERE external_order_id = $1',
      [`W-IDEM-${tag}`],
    );
    expect(rows).toEqual([{ shipping_pence: '399' }]);
  });

  it('[WEB-3][ORD-4][AT-9] the buyer goes to pii-vault first; db-main, kept answers and logs hold no buyer detail', async () => {
    const tag = randomUUID().slice(0, 8);
    expect((await push(order(`W-PII-${tag}`))).status).toBe(201);
    const [row] = await stored(`W-PII-${tag}`);
    const [record] = await records(`W-PII-${tag}`);
    expect(record?.pii_ref).toBeDefined();
    expect(row?.pii_ref).toBe(record?.pii_ref);
    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(logs.filter((l) => l.includes(PII_MARKER))).toEqual([]);
  });

  it('[WEB-3][ORD-4] a newer push corrects the address through the vault; an older one changes nothing', async () => {
    const tag = randomUUID().slice(0, 8);
    const id = `W-FIX-${tag}`;
    expect((await push(order(id))).status).toBe(201);
    const moved = {
      name: `${PII_MARKER}Web Buyer`,
      line1: `${PII_MARKER}9 Moved Road`,
      city: 'Testville',
      postcode: 'TE9 9TH',
      country: 'GB',
    };
    expect(
      (await push(order(id, { updatedAt: '2026-11-20T10:00:00Z', shippingAddress: moved }))).status,
    ).toBe(200);
    const read = async () =>
      (
        await web.readFull({
          workspaceId: A,
          piiRef: (await records(id))[0]?.pii_ref ?? '',
          purpose: 'order_detail',
          actorUserId: admin,
        })
      ).fields;
    expect(await read()).toMatchObject({
      address_line1: `${PII_MARKER}9 Moved Road`,
      postcode: 'TE9 9TH',
    });
    // Older than the stored update: nothing changes.
    await push(order(id, { updatedAt: '2026-11-20T09:30:00Z' }));
    expect(await read()).toMatchObject({ address_line1: `${PII_MARKER}9 Moved Road` });
    expect(await records(id)).toHaveLength(1);
  });

  it('[WEB-3] a body that is not a valid order is 422 with its field errors, and stores nothing', async () => {
    const tag = randomUUID().slice(0, 8);
    for (const [why, body] of [
      ['money not in pence', order(`W-422-${tag}-a`, { shippingGross: 3.99 })],
      ['not GBP', order(`W-422-${tag}-b`, { currency: 'EUR' })],
      ['no lines', order(`W-422-${tag}-c`, { lines: [] })],
    ] as const) {
      const res = await push(body);
      expect(res.status, why).toBe(422);
      expect((res.json().errors as unknown[]).length, why).toBeGreaterThan(0);
    }
    expect(
      (
        await root.query('SELECT 1 FROM app.orders WHERE external_order_id LIKE $1', [
          `W-422-${tag}%`,
        ])
      ).rows,
    ).toEqual([]);
  });

  it('[WEB-3][DEL-1] a cancel cancels the stored order and asks for its buyer details to go; an unknown order is 404', async () => {
    const tag = randomUUID().slice(0, 8);
    const ext = `W-C-${tag}`;
    const id = (await push(order(ext))).json().omnibridgeOrderId;
    const cancel = { cancelledAt: '2026-11-20T10:00:00Z', reason: 'Changed mind' };
    const res = await send(`/orders/${ext}/cancel`, cancel);
    expect(res.status, res.body).toBe(200);
    expect(res.json()).toEqual({ omnibridgeOrderId: id });
    const row = await root.query<{ status: string; cancelled_at: Date }>(
      'SELECT status, cancelled_at FROM app.orders WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.status).toBe('cancelled');
    expect(row.rows[0]?.cancelled_at.toISOString()).toBe('2026-11-20T10:00:00.000Z');
    expect(cancelled).toContain(id);
    // A repeat under another key changes nothing and answers the same.
    expect((await send(`/orders/${ext}/cancel`, cancel)).json()).toEqual({ omnibridgeOrderId: id });
    expect(cancelled.filter((c) => c === id)).toHaveLength(1);
    expect((await send(`/orders/W-NONE-${tag}/cancel`, cancel)).status).toBe(404);
  });

  it('[WEB-3][DEL-1] a cancel of an order already shipped answers 409 order_shipped and changes nothing (ADR-088)', async () => {
    const tag = randomUUID().slice(0, 8);
    const ext = `W-CS-${tag}`;
    const shipped = order(ext, { status: 'shipped', shippedAt: '2026-11-20T12:00:00Z' });
    const id = (await push(shipped)).json().omnibridgeOrderId;
    const before = await root.query<{ status: string }>(
      'SELECT status FROM app.orders WHERE id = $1',
      [id],
    );
    expect(before.rows[0]?.status).toBe('dispatched');
    const res = await send(`/orders/${ext}/cancel`, { cancelledAt: '2026-11-20T13:00:00Z' });
    expect(res.status, res.body).toBe(409);
    expect(res.json().code).toBe('order_shipped');
    const after = await root.query<{ status: string; cancelled_at: Date | null }>(
      'SELECT status, cancelled_at FROM app.orders WHERE id = $1',
      [id],
    );
    expect(after.rows[0]).toEqual({ status: 'dispatched', cancelled_at: null });
    expect(cancelled).not.toContain(id);
  });

  it('[WEB-3][ORD-9][VAT-6] a refund is recorded once per refundId: 201, then 200; an unknown order is 404', async () => {
    const tag = randomUUID().slice(0, 8);
    const ext = `W-R-${tag}`;
    const id = (await push(order(ext))).json().omnibridgeOrderId;
    const refund = { refundId: 'R-1', amountGross: 650, refundedAt: '2026-11-21T10:00:00Z' };
    const first = await send(`/orders/${ext}/refunds`, refund);
    expect(first.status, first.body).toBe(201);
    expect(first.json()).toEqual({ omnibridgeOrderId: id });
    const again = await send(`/orders/${ext}/refunds`, refund);
    expect(again.status).toBe(200);
    const rows = await root.query<{ amount: string }>(
      'SELECT amount_pence::text AS amount FROM app.refunds WHERE order_id = $1',
      [id],
    );
    expect(rows.rows).toEqual([{ amount: '650' }]);
    expect((await send(`/orders/W-NONE-${tag}/refunds`, refund)).status).toBe(404);
  });

  it('[WEB-3][CAT-5] products are stored as the account listings, by SKU, and a repeat updates them', async () => {
    const tag = randomUUID().slice(0, 8);
    const res = await send('/products', {
      products: [
        { externalSku: `P1-${tag}`, title: 'Mug', quantity: 4 },
        { externalSku: `P2-${tag}`, title: null },
      ],
    });
    expect(res.status, res.body).toBe(200);
    expect(res.json()).toEqual({ received: 2 });
    // FA-16, INV-7: the products are the website's listing read, so they are reconciled, which
    // switches a new account's held stock writes on when nothing drifts.
    expect(reconciled).toEqual([connection]);
    await send('/products', { products: [{ externalSku: `P1-${tag}`, title: 'Big mug' }] });
    const rows = await root.query<{ external_sku: string; title: string | null; provider: string }>(
      `SELECT external_sku, title, provider FROM app.listings
        WHERE channel_account_id = $1 AND external_sku LIKE $2 ORDER BY external_sku`,
      [connection, `%-${tag}`],
    );
    expect(rows.rows).toEqual([
      { external_sku: `P1-${tag}`, title: 'Big mug', provider: 'website' },
      { external_sku: `P2-${tag}`, title: null, provider: 'website' },
    ]);
  });

  it('[WEB-1][PLAT-2] with the website module off, every website call answers 404, even when signed', async () => {
    await moduleOn(false);
    try {
      const tag = randomUUID().slice(0, 8);
      expect((await push(order(`W-OFF-${tag}`))).status).toBe(404);
      expect(
        (await send(`/orders/W-OFF-${tag}/cancel`, { cancelledAt: '2026-11-20T10:00:00Z' })).status,
      ).toBe(404);
      expect(
        (
          await send(`/orders/W-OFF-${tag}/refunds`, {
            refundId: 'R1',
            amountGross: 100,
            refundedAt: '2026-11-20T10:00:00Z',
          })
        ).status,
      ).toBe(404);
      expect((await send('/products', { products: [{ externalSku: 'SKU-1' }] })).status).toBe(404);
      expect(await stored(`W-OFF-${tag}`)).toEqual([]);
    } finally {
      await moduleOn(true);
    }
  });
});
