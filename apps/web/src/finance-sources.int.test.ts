import { randomUUID } from 'node:crypto';
import { type TenantContext } from '@omnibridge/core';
import {
  AuditLog,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  CompanyRepository,
  createMainDb,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  Tenancy,
  TransferRepository,
  UserRepository,
  WorkspaceRepository,
  type ChannelEntry,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import {
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  wholeTransactions,
  type RoleCluster,
} from '@omnibridge/testkit';
import { PDFDocument } from '@cantoo/pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { renderTransferRecord } from './transfer-pdf.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
type Body = Record<string, unknown> & { items: Record<string, unknown>[] };

/** T-1701's routes on real PostgreSQL: fees, payouts and transfers between companies. */
describe('finance source routes (T-1701)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let channels: ChannelFinanceRepository;
  let server: ReturnType<typeof buildWebApp>;
  let ebayReady = false;
  const W = {
    id: randomUUID(),
    admin: randomUUID(),
    /** The Finance tab, both companies. */
    finance: randomUUID(),
    /** The Finance tab, the first company only. */
    single: randomUUID(),
    first: '',
    second: '',
    amazon: '',
    ebay: '',
  };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const send = (
    userId: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
  ) =>
    server.inject({
      method,
      url: `/api/finance${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W.id, userId, sessionId: `s-${userId}` }),
        origin: APP,
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const call = async (...args: Parameters<typeof send>) => {
    const res = await send(...args);
    return { status: res.statusCode, body: res.json<Body>() };
  };
  const entry = (over: Partial<ChannelEntry>): ChannelEntry => ({
    transactionRef: 'T-1',
    line: 'fee:Commission',
    kind: 'fee',
    code: 'Commission',
    amount: -360,
    vat: null,
    orderRef: '202-0000001-0000001',
    payoutRef: 'P-1',
    postedAt: new Date('2026-12-01T10:00:00Z'),
    ...over,
  });
  const transfer = (over: object = {}) => ({
    client_ref: randomUUID(),
    from_company_id: W.first,
    to_company_id: W.second,
    type: 'fulfilment_service',
    transfer_date: '2026-12-10',
    description: 'Packing for November',
    lines: [
      { description: 'Packing', net_pence: 333, vat_treatment: 'standard' },
      { description: 'Storage', net_pence: 334, vat_treatment: 'standard' },
      { description: 'Shared rent', net_pence: 1_000, vat_treatment: 'internal' },
    ],
    ...over,
  });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    channels = new ChannelFinanceRepository(db.db);
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Finance sources' });
      await users.create(ctx, { id: W.admin, email: 'admin@example.test', name: 'Admin' });
      await members.add(ctx, { userId: W.admin, role: 'admin' });
    });
    const company = (name: string) =>
      inW((c) =>
        new CompanyRepository(db.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: address,
          vatNumber: 'GB123456789',
        }),
      );
    W.first = await company('First');
    W.second = await company('Zweite Łódź');
    for (const [id, companyIds] of [
      [W.finance, [W.first, W.second]],
      [W.single, [W.first]],
    ] as const) {
      await tenancy.run({ workspaceId: W.id, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs: ['finance'],
          companyIds: [...companyIds],
        });
      });
    }
    const account = (provider: 'amazon' | 'ebay', companyId: string) =>
      inW((c) =>
        new ChannelAccountRepository(db.db).create(c, { companyId, provider, displayName: 'UK' }),
      );
    W.amazon = await account('amazon', W.first);
    W.ebay = await account('ebay', W.second);
    const at = new Date('2026-12-05T10:00:00Z');
    const amazon = {
      channelAccountId: W.amazon,
      companyId: W.first,
      provider: 'amazon' as const,
    };
    await inW(async (c) => {
      await channels.position(c, amazon, at, 1_000);
      await channels.ran(c, W.amazon, true, at);
      await channels.storeEntries(
        c,
        amazon,
        wholeTransactions([
          entry({}),
          entry({ line: 'sale:Shipment', kind: 'sale', code: 'Shipment', amount: 2_000 }),
          entry({ transactionRef: 'T-2', line: 'fee:NewFee', code: 'NewFee', amount: -100 }),
        ]),
        at,
      );
      await channels.storePayouts(
        c,
        amazon,
        [
          {
            payoutRef: 'P-1',
            state: 'paid',
            net: 1_545,
            opening: 0,
            periodFrom: at,
            periodTo: at,
            paidAt: at,
          },
        ],
        at,
      );
      await channels.storeEntries(
        c,
        { channelAccountId: W.ebay, companyId: W.second, provider: 'ebay' },
        wholeTransactions([entry({ line: 'fee:AD_FEE:-', code: 'AD_FEE', amount: -250 })]),
        at,
      );
    });
    server = buildWebApp({
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      financeSources: {
        channels,
        transfers: new TransferRepository(db.db, { render: renderTransferRecord }),
        ebayReady: () => Promise.resolve(ebayReady),
      },
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
  });

  it('[FEE-1][EBAY-6] each account says how far it is read; eBay waits for OmniBridge’s key', async () => {
    const states = async () =>
      (await call(W.finance, 'GET', '/sources')).body.items.map((s) => [s.provider, s.state]);
    expect(await states()).toEqual([
      ['amazon', 'working'],
      ['ebay', 'not_ready'],
    ]);
    ebayReady = true;
    expect(await states()).toEqual([
      ['amazon', 'working'],
      ['ebay', 'reading_history'],
    ]);
  });

  it('[FEE-1][PERM-3] a user sees the fees of their own companies only, and the totals match them', async () => {
    const all = await call(W.finance, 'GET', '/fees');
    expect(all.body.total).toBe(3);
    const mine = await call(W.single, 'GET', '/fees');
    expect(mine.body.items.map((f) => f.gross_pence)).toEqual(expect.arrayContaining([360, 100]));
    expect(mine.body).toMatchObject({ total: 2, totals: { gross_pence: 460 } });
    expect((await call(W.single, 'GET', `/fees?company_id=${W.second}`)).status).toBe(404);
    // The channel gave the order; OmniBridge does not hold it, so there is no link.
    expect(mine.body.items[0]).toMatchObject({
      order: { id: null, order_ref: '202-0000001-0000001' },
      charged_on: '2026-12-01',
      counted_on: null,
    });
  });

  it('[FEE-2] an unknown type claims no VAT until an admin decides; the decision counts at once', async () => {
    const types = await call(W.finance, 'GET', '/fee-types?undecided=true');
    const type = types.body.items.find((t) => t.code === 'NewFee');
    expect(type).toMatchObject({ treatment: null, decided_by: null, fee_count: 1 });
    const url = `/fee-types/${String(type?.id)}`;
    const decision = { treatment: 'uk_vat', amount_includes_vat: false };
    expect((await call(W.finance, 'PUT', url, decision)).status).toBe(403);
    expect((await call(W.admin, 'PUT', url, { treatment: 'uk_vat' })).status).toBe(400);
    const saved = await call(W.admin, 'PUT', url, decision);
    expect(saved.body).toMatchObject({ treatment: 'uk_vat', decided_by: 'admin' });
    const fees = await call(W.finance, 'GET', `/fees?fee_type_id=${String(type?.id)}`);
    expect(fees.body.items).toMatchObject([
      { vat_source: 'derived', net_pence: 100, vat_pence: 20, gross_pence: 120 },
    ]);
  });

  it('[FEE-2] the channel’s own invoice total is beside what was counted; null takes it away', async () => {
    const url = `/channel-invoices/${W.amazon}/2026-12`;
    expect((await call(W.finance, 'PUT', url, { invoice_vat_pence: 90 })).status).toBe(403);
    const saved = await call(W.admin, 'PUT', url, { invoice_vat_pence: 90 });
    const counted = saved.body.counted_vat_pence as number;
    expect(saved.body).toMatchObject({
      invoice_vat_pence: 90,
      difference_pence: 90 - counted,
      filed: false,
    });
    const gone = await call(W.admin, 'PUT', url, { invoice_vat_pence: null });
    expect(gone.body).toMatchObject({ invoice_vat_pence: null, difference_pence: null });
    const list = await call(W.finance, 'GET', '/channel-invoices?from_month=2026-12');
    expect(list.body.items).toHaveLength(2);
    expect((await call(W.admin, 'PUT', '/channel-invoices/nope/2026-13', {})).status).toBe(400);
  });

  it('[FEE-4][FIN-2] a payout says what does not add up, and its rows are there page by page', async () => {
    const list = await call(W.single, 'GET', '/payouts');
    const [first] = list.body.items;
    expect(first).toMatchObject({
      payout_ref: 'P-1',
      gross_sales_pence: 2_000,
      fees_pence: -480,
      unexplained_pence: 25,
      net_paid_pence: 1_545,
    });
    expect(list.body.totals).toMatchObject({ net_paid_pence: 1_545 });
    const one = await call(W.single, 'GET', `/payouts/${String(first?.id)}?kind=fee&limit=20`);
    // Both are of one day, so their order says nothing.
    const rows = one.body.rows as {
      total: number;
      items: { kind: string; amount_pence: number }[];
    };
    expect(rows.total).toBe(2);
    expect(rows.items.toSorted((x, y) => x.amount_pence - y.amount_pence)).toMatchObject([
      { kind: 'fee', label: 'Referral fee', amount_pence: -360 },
      { kind: 'fee', label: 'New fee', amount_pence: -120 },
    ]);
  });

  it('[ICT-1][ICT-2][ICT-3] a transfer needs both companies, rounds VAT once per rate and keeps its PDF', async () => {
    expect((await call(W.single, 'POST', '/transfers', transfer())).status).toBe(404);
    const body = transfer();
    const made = await call(W.finance, 'POST', '/transfers', body);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      reference: 'ICT-00001',
      state: 'posted',
      net_pence: 1_667,
      // 20% of 6.67 is 1.334: 1.33, not 0.67 + 0.67.
      vat_pence: 133,
      gross_pence: 1_800,
      pdf_versions: [{ version: 1 }],
    });
    // The same request again is the same transfer.
    const again = await call(W.finance, 'POST', '/transfers', body);
    expect(again.body.id).toBe(made.body.id);
    // Somebody without both companies does not know it exists.
    const url = `/transfers/${String(made.body.id)}`;
    expect((await call(W.single, 'GET', url)).status).toBe(404);
    expect((await call(W.single, 'GET', '/transfers')).body.total).toBe(0);

    const pdf = await send(W.finance, 'GET', `${url}/pdf/1`);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const doc = await PDFDocument.load(pdf.rawPayload, { updateMetadata: false });
    expect(doc.getTitle()).toBe('Intercompany transfer record ICT-00001');
    expect((await send(W.single, 'GET', `${url}/pdf/1`)).statusCode).toBe(404);
    expect((await send(W.finance, 'GET', `${url}/pdf/2`)).statusCode).toBe(404);
  });

  it('[ICT-4] only an admin edits or deletes, with a reason; each version stays readable', async () => {
    const made = await call(W.finance, 'POST', '/transfers', transfer());
    const url = `/transfers/${String(made.body.id)}`;
    const edit = { expected_version: 1, reason: 'The rent was for October', description: 'Rent' };
    expect((await call(W.finance, 'PATCH', url, edit)).status).toBe(403);
    expect((await call(W.admin, 'PATCH', url, { ...edit, reason: 'Short' })).status).toBe(400);
    const edited = await call(W.admin, 'PATCH', url, edit);
    expect(edited.body).toMatchObject({
      version: 2,
      description: 'Rent',
      pdf_versions: [{ version: 2 }, { version: 1 }],
    });
    expect(edited.body.history).toMatchObject([
      {
        action: 'edited',
        reason: 'The rent was for October',
        user_name: 'Admin',
        changes: [{ field: 'description', before: 'Packing for November', after: 'Rent' }],
      },
      { action: 'created' },
    ]);
    // Somebody else was first.
    const late = await call(W.admin, 'POST', `${url}/delete`, {
      expected_version: 1,
      reason: 'It was entered twice',
    });
    expect(late).toMatchObject({ status: 409, body: { code: 'version_conflict' } });
    const gone = await call(W.admin, 'POST', `${url}/delete`, {
      expected_version: 2,
      reason: 'It was entered twice',
    });
    expect(gone.body).toMatchObject({ state: 'deleted', version: 3 });
    expect((await send(W.finance, 'GET', `${url}/pdf/1`)).statusCode).toBe(200);
    expect((await call(W.admin, 'PATCH', url, { ...edit, expected_version: 3 })).status).toBe(409);
    const decided = { expected_version: 3, decision: 'confirm' };
    expect((await call(W.admin, 'POST', `${url}/decision`, decided)).status).toBe(409);
    const { items: audit } = await inW((c) => new AuditLog(db.db).list(c, {}, { limit: 200 }));
    expect(audit.filter((e) => e.entityId === made.body.id).map((e) => e.action)).toEqual([
      'intercompany.deleted',
      'intercompany.edited',
      'intercompany.created',
    ]);
  });

  it('[FIN-3][ICT-4] the audit entry of an edited transfer shows its description and lines, before and after', async () => {
    const line = (description: string, net_pence: number) => ({
      description,
      net_pence,
      vat_treatment: 'zero',
    });
    const long = 'x'.repeat(200);
    const made = await call(
      W.finance,
      'POST',
      '/transfers',
      transfer({ description: 'Rent', lines: [line('Unit 4', 50_000)] }),
    );
    expect(made.status).toBe(201);
    const url = `/transfers/${String(made.body.id)}`;
    const reason = 'The rent was split over two units';
    const edited = await call(W.admin, 'PATCH', url, {
      expected_version: 1,
      reason,
      description: 'Rent for November',
      // The sums stay the same, so before this only the version number differed.
      lines: [line('Unit 4', 30_000), line(long, 20_000)],
    });
    expect(edited.status).toBe(200);
    const { items } = await inW((c) =>
      new AuditLog(db.db).list(
        c,
        { entityId: String(made.body.id), action: 'intercompany.edited' },
        { limit: 5 },
      ),
    );
    expect(items.map((e) => [e.before, e.after, e.reason])).toEqual([
      [
        { version: 1, description: 'Rent', lines: ['Unit 4: 50000 (zero)'] },
        {
          version: 2,
          description: 'Rent for November',
          lines: ['Unit 4: 30000 (zero)', `${long}: 20000 (zero)`],
        },
        reason,
      ],
    ]);
  });

  it('[ICT-3][AUD-1] a record with 50 long lines and names of another script is drawn on more pages', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => ({
      description: `${String(i)} ${'Überlanger Text 中文 '.repeat(9)}`.slice(0, 200),
      net_pence: 1_000_000,
      vat_treatment: 'zero',
    }));
    const made = await call(W.finance, 'POST', '/transfers', transfer({ lines }));
    expect(made.status).toBe(201);
    const pdf = await send(W.finance, 'GET', `/transfers/${String(made.body.id)}/pdf/1`);
    const doc = await PDFDocument.load(pdf.rawPayload);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    // AUD-1: an edit of so many lines is stored as well; its entry has the changed one.
    const last = { description: 'The last one, changed', net_pence: 1, vat_treatment: 'zero' };
    const edited = await call(W.admin, 'PATCH', `/transfers/${String(made.body.id)}`, {
      expected_version: 1,
      reason: 'One line was wrong',
      description: '文'.repeat(500),
      lines: [...lines.slice(0, 49), last],
    });
    expect(edited.status).toBe(200);
    const { items } = await inW((c) =>
      new AuditLog(db.db).list(
        c,
        { entityId: String(made.body.id), action: 'intercompany.edited' },
        { limit: 5 },
      ),
    );
    expect(items[0]?.after).toMatchObject({ lines: ['The last one, changed: 1 (zero)'] });
    // Every line another one, both sides as large as they get.
    const all = await call(W.admin, 'PATCH', `/transfers/${String(made.body.id)}`, {
      expected_version: 2,
      reason: 'All lines were wrong',
      lines: lines.map((l) => ({ ...l, net_pence: 2_000_000 })),
    });
    expect(all.status).toBe(200);
  });
});
