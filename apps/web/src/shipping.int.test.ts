import { randomUUID } from 'node:crypto';
import { Notifier } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  ShippingRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { buildMockServer } from '@omnibridge/provider-mocks';
import {
  PII_MARKER,
  scanDatabaseForMarkers,
  scanTextForMarkers,
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  type RoleCluster,
} from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { createEvriFlow } from './oauth-exchange.ts';

/** Every log line the app writes, for the marker scan (AT-9). */
const logLines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: {
    write: (line: string) => {
      logLines.push(line);
      return 0;
    },
  },
});
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };

/**
 * The shipping routes of T-1201 (EVRI-2, SHIP-1, SHP-2, SHP-7, SHP-9, SHP-5): connecting Evri with
 * a pasted code, label requests that queue one job per shipment in the request's transaction, and
 * the refusals a user meets in plain words.
 */
describe('shipping routes (T-1201)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  const mock = buildMockServer(createLogger({ service: 'mock', version: '0', level: 'silent' }));
  let mockUrl = '';
  const A = randomUUID();
  const admin = randomUUID();
  let company = '';
  let ebay = '';
  const sent: { type: string; key: string }[] = [];
  /** Full reads the slips made, by purpose (DP-7: each one logged by the vault). */
  const reads: { piiRef: string; purpose: string }[] = [];

  const app = () =>
    buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      shipping: {
        shipping: new ShippingRepository(db.db),
        vault: {
          mergeLabels: () => Promise.resolve(new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF\n'))),
          storedLabels: () => Promise.resolve({ label_ids: [] }),
          mask: (_ws, refs) =>
            Promise.resolve({
              records: refs.map((r) => ({
                pii_ref: r,
                fields: { name: 'P*** B***', postcode: 'BT7' },
              })),
            }),
          readFull: (req) => {
            reads.push({ piiRef: req.piiRef, purpose: req.purpose });
            return Promise.resolve({
              pii_ref: req.piiRef,
              kind: 'buyer_contact',
              subject_type: 'order',
              subject_id: 'x',
              fields: {
                name: `${PII_MARKER}Slip Buyer`,
                address_line1: `${PII_MARKER}1 Slip Street`,
                city: 'Belfast',
                postcode: 'BT7 1AA',
              },
            });
          },
        },
        outbound: {
          dispatch: () => Promise.resolve(),
        },
        queue: {
          send: (def, input) => {
            sent.push({ type: def.type, key: input.idempotencyKey });
            return Promise.resolve({ id: randomUUID(), created: true });
          },
        },
        audit: new AuditLog(db.db),
        evri: createEvriFlow({
          mode: 'mock',
          mocksUrl: mockUrl,
          mocksPublicUrl: mockUrl,
          secrets: (name) => Promise.resolve(new Secret(`synthetic-${name}`)),
        }),
        accounts: new ChannelAccountRepository(db.db),
        credentials: new AccountCredentials(
          db.db,
          new CredentialRepository({
            keyring: parseKeyring('secrets', generateKekLine(1)),
            logger,
          }),
        ),
        connections: new ConnectionRepository(db.db, { environment: 'mock' }),
        notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      },
    });
  const asAdmin = sessionHeaders({ workspaceId: A, userId: admin, sessionId: 'session-admin' });
  const order = async () => {
    const id = randomUUID();
    await root.query(
      `INSERT INTO app.orders
         (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
          pii_subject, pii_ref, status, raw_status, placed_at, source_updated_at, tax_point_date,
          goods_pence, gross_pence, stock_moves, created_at, updated_at)
       VALUES ($1, $2, $3, 'ebay', 'ebay', $4::uuid, $5::text, $4::uuid::text || ':' || $5,
               gen_random_uuid(), 'awaiting_dispatch', 'x', now(), now(), now()::date, 1499, 1499,
               false, now(), now())`,
      [A, id, company, ebay, `W-${id.slice(0, 6)}`],
    );
    return id;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    await tenancy.run({ workspaceId: A, companyIds: [], userId: admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Ship test' });
      await new UserRepository(db.db).create(ctx, {
        id: admin,
        email: `${admin}@example.test`,
        name: 'admin',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: admin, role: 'admin' });
    });
    company = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new CompanyRepository(db.db).create(ctx, {
        legalName: 'Ship Ltd',
        tradingName: 'Ship',
        registeredAddress: address,
      }),
    );
    ebay = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: company,
        provider: 'ebay',
        displayName: 'eBay',
      }),
    );
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[EVRI-2][SHIP-1] an admin gets Evri’s sign-in page, pastes the code, and the account is stored with its token encrypted', async () => {
    const server = app();
    const url = await server.inject({
      method: 'GET',
      url: '/api/connections/evri/authorise-url',
      headers: asAdmin,
    });
    expect(url.statusCode, url.body).toBe(200);
    const page = new URL(url.json<{ url: string }>().url);
    expect(page.pathname).toBe('/evri/customer/authorize');
    expect(page.searchParams.get('response_type')).toBe('code');
    expect(page.searchParams.get('redirect_uri')).toBe('https://localhost:8080');
    const code = '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';
    const res = await server.inject({
      method: 'POST',
      url: '/api/connections/evri',
      headers: asAdmin,
      payload: { company_id: company, display_name: 'Evri', auth_code: code },
    });
    expect(res.statusCode, res.body).toBe(201);
    const account = res.json<{ id: string; provider: string }>();
    expect(account.provider).toBe('evri');
    const stored = await root.query<{ kind: string; n: string }>(
      `SELECT kind, count(*)::text AS n FROM app.credentials WHERE channel_account_id = $1 GROUP BY kind`,
      [account.id],
    );
    expect(stored.rows).toEqual([{ kind: 'evri.api_key', n: '1' }]);
    const carriers = await server.inject({
      method: 'GET',
      url: '/api/shipping/carriers',
      headers: asAdmin,
    });
    expect(
      carriers.json<{ items: { id: string; services: { code: string }[] }[] }>().items,
    ).toEqual([
      expect.objectContaining({
        id: account.id,
        services: [
          expect.objectContaining({ code: 'standard' }),
          expect.objectContaining({ code: 'signature' }),
          expect.objectContaining({ code: 'next_day' }),
        ],
      }),
    ]);
  });

  it('[SHP-2][SHP-7][AUD-1] labels are requested in one call: one job per shipment, refusals in the batch, costs per service', async () => {
    const server = app();
    const [evri] = (
      await server.inject({ method: 'GET', url: '/api/shipping/carriers', headers: asAdmin })
    ).json<{ items: { id: string }[] }>().items;
    const evriId = evri?.id ?? '';
    const costs = await server.inject({
      method: 'PUT',
      url: `/api/connections/${evriId}/service-costs`,
      headers: asAdmin,
      payload: { items: [{ service_code: 'standard', cost_pence: 279, vat_rate_bp: 2000 }] },
    });
    expect(costs.statusCode, costs.body).toBe(200);
    // AUD-1: what a label cost before and what it costs now.
    const dearer = await server.inject({
      method: 'PUT',
      url: `/api/connections/${evriId}/service-costs`,
      headers: asAdmin,
      payload: { items: [{ service_code: 'standard', cost_pence: 289, vat_rate_bp: 2000 }] },
    });
    expect(dearer.statusCode).toBe(200);
    const changes = await root.query<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM app.audit_events WHERE action = 'shipping.costs_changed'
        ORDER BY occurred_at, id`,
    );
    expect(changes.rows).toEqual([
      {
        before: { service_count: 0, costs: [] },
        after: { service_count: 1, costs: ['standard: 279 (2000)'] },
      },
      { before: { costs: ['standard: 279 (2000)'] }, after: { costs: ['standard: 289 (2000)'] } },
    ]);
    const unknown = await server.inject({
      method: 'PUT',
      url: `/api/connections/${evriId}/service-costs`,
      headers: asAdmin,
      payload: { items: [{ service_code: 'saturday', cost_pence: 1, vat_rate_bp: 2000 }] },
    });
    expect(unknown.statusCode).toBe(400);
    const [o1, o2] = [await order(), await order()];
    sent.length = 0;
    const res = await server.inject({
      method: 'POST',
      url: '/api/shipping/labels',
      headers: asAdmin,
      payload: {
        orders: [
          {
            order_id: o1,
            carrier_account_id: evriId,
            service_code: 'standard',
            parcels: [{ weight_g: 500 }],
          },
          {
            order_id: o2,
            carrier_account_id: evriId,
            service_code: 'teleport',
            parcels: [{ weight_g: 500 }],
          },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(202);
    const batch = res.json<{
      items: { state: string; refusal: string | null; shipment_id: string | null }[];
    }>();
    expect(batch.items.map((i) => [i.state, i.refusal])).toEqual([
      ['queued', null],
      ['refused', 'unknown_service'],
    ]);
    expect(sent).toEqual([
      { type: 'labels.create', key: `labels.create:${batch.items[0]?.shipment_id ?? ''}` },
    ]);
    // A label still being bought cannot be printed or voided yet.
    const shipmentId = batch.items[0]?.shipment_id ?? '';
    const print = await server.inject({
      method: 'POST',
      url: '/api/shipping/labels/print',
      headers: asAdmin,
      payload: { shipment_ids: [shipmentId] },
    });
    expect(print.statusCode).toBe(409);
    const voided = await server.inject({
      method: 'POST',
      url: `/api/shipping/shipments/${shipmentId}/void`,
      headers: asAdmin,
    });
    expect(voided.statusCode).toBe(409);
    expect(voided.json<{ code: string }>().code).toBe('conflict');
    const shipment = await server.inject({
      method: 'GET',
      url: `/api/shipping/shipments/${shipmentId}`,
      headers: asAdmin,
    });
    expect(shipment.json<{ cost_pence: number; vat_rate_bp: number }>()).toMatchObject({
      cost_pence: 289,
      vat_rate_bp: 2000,
    });
  });

  it('[SAFE-3] a label request answers 409 while maintenance is on, and nothing is queued (S5-20261204-02)', async () => {
    const server = app();
    const [evri] = (
      await server.inject({ method: 'GET', url: '/api/shipping/carriers', headers: asAdmin })
    ).json<{ items: { id: string }[] }>().items;
    const evriId = evri?.id ?? '';
    const [o1, o2] = [await order(), await order()];
    const labels = () =>
      server.inject({
        method: 'POST',
        url: '/api/shipping/labels',
        headers: asAdmin,
        payload: {
          orders: [
            {
              order_id: o1,
              carrier_account_id: evriId,
              service_code: 'standard',
              parcels: [{ weight_g: 500 }],
            },
          ],
        },
      });
    const shipmentRows = async () =>
      (
        await root.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM app.shipment_orders WHERE order_id = ANY ($1::uuid[])`,
          [[o1, o2]],
        )
      ).rows[0]?.n;
    await root.query(
      `INSERT INTO app.platform_settings (key, value, updated_at, updated_by)
       VALUES ('maintenance', 'true', now(), $1)
       ON CONFLICT (key) DO UPDATE SET value = 'true'`,
      [admin],
    );
    sent.length = 0;
    try {
      const res = await labels();
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({
        detail: 'OmniBridge is in maintenance; labels can be bought again when it ends',
      });
      const together = await server.inject({
        method: 'POST',
        url: '/api/shipping/ship-together',
        headers: asAdmin,
        payload: {
          group_id: randomUUID(),
          order_ids: [o1, o2],
          carrier_account_id: evriId,
          service_code: 'standard',
          parcels: [{ weight_g: 500 }],
        },
      });
      expect(together.statusCode, together.body).toBe(409);
      expect(sent).toEqual([]);
      expect(await shipmentRows()).toBe('0');
    } finally {
      await root.query(`DELETE FROM app.platform_settings WHERE key = 'maintenance'`);
    }
    // Maintenance off: the same request buys again.
    expect((await labels()).statusCode).toBe(202);
    expect(sent.map((s) => s.type)).toEqual(['labels.create']);
  });

  it('[SHP-6][AT-9] packing slips are rendered on demand from a logged full read and never stored', async () => {
    const server = app();
    const o = await order();
    reads.length = 0;
    // SHP-6: slips are optional; with the setting off (the default) the route is not there.
    const off = await server.inject({
      method: 'POST',
      url: '/api/shipping/packing-slips',
      headers: asAdmin,
      payload: { order_ids: [o] },
    });
    expect(off.statusCode).toBe(404);
    expect(reads).toEqual([]);
    // Turned on directly (the settings route and its audit are the next test's).
    const slipsOn = (on: boolean) =>
      tenancy.runWorkspace({ workspaceId: A }, async (ctx) => {
        const repo = new ShippingRepository(db.db);
        await repo.putSettings(ctx, { ...(await repo.settings(ctx)), packingSlipEnabled: on });
      });
    await slipsOn(true);
    logLines.length = 0;
    const res = await server.inject({
      method: 'POST',
      url: '/api/shipping/packing-slips',
      headers: asAdmin,
      payload: { order_ids: [o] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(reads.map((r) => r.purpose)).toEqual(['packing_slip']);
    // Nothing of the slip is kept: no row, job or log line holds the buyer's details.
    expect(await scanDatabaseForMarkers(cluster)).toEqual([]);
    expect(scanTextForMarkers(logLines)).toEqual([]);
    // An order the user cannot see is a 404, and nothing is read.
    const missing = await server.inject({
      method: 'POST',
      url: '/api/shipping/packing-slips',
      headers: asAdmin,
      payload: { order_ids: [randomUUID()] },
    });
    expect(missing.statusCode).toBe(404);
    expect(reads).toHaveLength(1);
    await slipsOn(false);
  });

  it('[SHP-3][SHP-1] admins replace the ordered rules, audited; the desk suggests the first match and a user may override it', async () => {
    const server = app();
    const evri = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: company,
        provider: 'evri',
        displayName: 'Evri rules',
      }),
    );
    const rules = [
      {
        name: 'Northern Ireland',
        enabled: true,
        conditions: { postcode_prefixes: ['BT'] },
        carrier_account_id: evri,
        service_code: 'next_day',
      },
      {
        name: 'Everything else',
        enabled: true,
        conditions: {},
        carrier_account_id: evri,
        service_code: 'standard',
      },
    ];
    const put = await server.inject({
      method: 'PUT',
      url: '/api/shipping/rules',
      headers: asAdmin,
      payload: { items: rules },
    });
    expect(put.statusCode, put.body).toBe(200);
    const saved = put.json<{ items: { id: string; name: string }[] }>().items;
    expect(saved.map((r) => r.name)).toEqual(['Northern Ireland', 'Everything else']);
    const get = await server.inject({
      method: 'GET',
      url: '/api/shipping/rules',
      headers: asAdmin,
    });
    expect(get.json()).toEqual(put.json());
    // A rule naming a service the carrier does not offer, or an unknown account, is refused.
    const bad = await server.inject({
      method: 'PUT',
      url: '/api/shipping/rules',
      headers: asAdmin,
      payload: { items: [{ ...rules[0], service_code: 'teleport' }] },
    });
    expect(bad.statusCode).toBe(400);
    const unknown = await server.inject({
      method: 'PUT',
      url: '/api/shipping/rules',
      headers: asAdmin,
      payload: { items: [{ ...rules[0], carrier_account_id: randomUUID() }] },
    });
    expect(unknown.statusCode).toBe(404);
    const audit = await root.query(
      `SELECT before, after FROM app.audit_events WHERE action = 'shipping.rules_changed'`,
    );
    expect(audit.rows).toEqual([
      {
        before: { rule_count: 0, rules: [] },
        after: {
          rule_count: 2,
          rules: [
            expect.stringMatching(/^Northern Ireland: /) as string,
            expect.stringMatching(/^Everything else: /) as string,
          ],
        },
      },
    ]);
    // The desk: the masked outward code "BT7" matches the first rule.
    const o = await order();
    await root.query(
      `INSERT INTO app.order_lines
         (workspace_id, id, company_id, order_id, line_no, external_line_id, external_sku, title,
          quantity, unit_gross_pence, line_gross_pence, provisional_rate_bp, stored_unmapped,
          created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 1, 'L1', 'MOCK-SKU-1', 'Mock item', 1, 1499, 1499,
               2000, true, now())`,
      [A, company, o],
    );
    const desk = await server.inject({
      method: 'GET',
      url: '/api/shipping/desk',
      headers: asAdmin,
    });
    expect(desk.statusCode, desk.body).toBe(200);
    const row = desk
      .json<{ items: { order_id: string; suggestion: unknown; buyer: unknown }[] }>()
      .items.find((r) => r.order_id === o);
    expect(row).toMatchObject({ delivery_service: null });
    expect(row?.suggestion).toEqual({
      carrier_account_id: evri,
      service_code: 'next_day',
      rule_id: saved[0]?.id,
      rule_name: 'Northern Ireland',
    });
    expect(row?.buyer).toEqual({ name: 'P*** B***', postcode: 'BT7' });
    // ADR-096 (2): the lines to pack come with the row, for a Shipping-only user too.
    const lines = desk
      .json<{ items: { order_id: string; lines: { id: string }[] }[] }>()
      .items.find((r) => r.order_id === o)?.lines;
    expect(lines).toEqual([
      { id: lines?.[0]?.id, sku: 'MOCK-SKU-1', title: 'Mock item', quantity: 1 },
    ]);
    expect(lines?.[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    // ADR-096 (3): a count per ship-by pill, the same whichever pill is chosen.
    await root.query(
      `UPDATE app.orders SET ship_by = now() - interval '1 hour',
              delivery_service = 'NEXT_DAY', delivery_level = 'next_day' WHERE id = $1`,
      [o],
    );
    type Counted = {
      total: number;
      counts: Record<string, { total: number; capped: boolean }>;
      items: { order_id: string; delivery_service: unknown }[];
    };
    const all = (
      await server.inject({ method: 'GET', url: '/api/shipping/desk', headers: asAdmin })
    ).json<Counted>();
    const overdue = (
      await server.inject({
        method: 'GET',
        url: '/api/shipping/desk?ship_by=overdue',
        headers: asAdmin,
      })
    ).json<Counted>();
    expect(all.counts.all).toEqual({ total: all.total, capped: false });
    expect(overdue.counts).toEqual(all.counts);
    // SHP-9: the service its buyer paid for, as the channel names it and as we read it.
    expect(overdue.items.find((r) => r.order_id === o)?.delivery_service).toEqual({
      code: 'NEXT_DAY',
      level: 'next_day',
    });
    expect(overdue.total).toBe(all.counts.overdue?.total);
    expect(all.counts.overdue?.total).toBeGreaterThanOrEqual(1);
  });

  it('[TRK-3][TRK-2] an order’s tracking pushes are listed; an unknown push or order is a 404', async () => {
    const server = app();
    const o = await order();
    const list = await server.inject({
      method: 'GET',
      url: `/api/orders/${o}/tracking`,
      headers: asAdmin,
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toEqual({ items: [] });
    const missing = await server.inject({
      method: 'GET',
      url: `/api/orders/${randomUUID()}/tracking`,
      headers: asAdmin,
    });
    expect(missing.statusCode).toBe(404);
    const resend = await server.inject({
      method: 'POST',
      url: `/api/shipping/tracking/${randomUUID()}/resend`,
      headers: asAdmin,
    });
    expect(resend.statusCode).toBe(404);
  });

  it('[SHP-4][SHP-6] shipping settings default and round-trip, audited', async () => {
    const server = app();
    const get = await server.inject({
      method: 'GET',
      url: '/api/shipping/settings',
      headers: asAdmin,
    });
    expect(get.json()).toEqual({
      auto_dispatch_on_label: true,
      label_format: 'THERMAL',
      packaging_allowance_g: 150,
      packing_slip_enabled: false,
      tracking_hold_minutes: 30,
    });
    const body = { ...get.json<Record<string, unknown>>(), tracking_hold_minutes: 45 };
    const put = await server.inject({
      method: 'PUT',
      url: '/api/shipping/settings',
      headers: asAdmin,
      payload: body,
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toEqual(body);
    const audit = await root.query(
      `SELECT count(*)::text AS n FROM app.audit_events WHERE action = 'shipping.settings_changed'`,
    );
    expect(audit.rows[0]).toEqual({ n: '1' });
  });
});
