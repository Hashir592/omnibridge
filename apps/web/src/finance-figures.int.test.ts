import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AuditLog,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  CompanyRepository,
  createMainDb,
  ExpenseImporter,
  FileRepository,
  FinanceFigureRepository,
  FinanceRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  TransferRepository,
  UserRepository,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type ChannelEntry,
  type MainDbHandle,
} from '@omnibridge/db';
import { EncryptedLocalFileStore, FileKeyStore } from '@omnibridge/files';
import { createLogger } from '@omnibridge/logger';
import {
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  wholeTransactions,
  type RoleCluster,
} from '@omnibridge/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { renderTransferRecord } from './transfer-pdf.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
type Body = Record<string, unknown> & { items: Record<string, unknown>[] };
/** Stagger 1's quarter that is long over. */
const Q = { from: '2026-04-01', to: '2026-06-30' };
const RANGE = `from=${Q.from}&to=${Q.to}`;
/** A note is free text: it goes into no file. */
const NOTE = 'Ask the landlord about the deposit';

/** T-1702's routes on real PostgreSQL and a real file store. */
describe('finance figure routes (T-1702)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let finance: FinanceRepository;
  let channels: ChannelFinanceRepository;
  let store: EncryptedLocalFileStore;
  let server: ReturnType<typeof buildWebApp>;
  let expenseId = '';
  const root = mkdtempSync(join(tmpdir(), 'ob-figures-'));
  const pdf = Buffer.from('%PDF-1.7 a rent invoice');
  const W = {
    id: randomUUID(),
    admin: randomUUID(),
    /** The Finance tab, both companies. */
    finance: randomUUID(),
    /** The Finance tab, the first company only. */
    single: randomUUID(),
    /** The Sales & Profit tab, both companies, without Finance. */
    sales: randomUUID(),
    first: '',
    second: '',
    amazon: '',
  };
  const BY = { actor: { kind: 'user' as const, userId: W.admin } };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const send = (
    userId: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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
  /** A CSV as its rows, without the BOM. */
  const report = async (userId: string, url: string) => {
    const res = await send(userId, 'GET', url);
    expect([url, res.statusCode]).toEqual([url, 200]);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);
    expect(res.payload).not.toContain(NOTE);
    return res.payload
      .slice(1)
      .trimEnd()
      .split('\r\n')
      .map((l) => l.split(','));
  };
  const vat = (path: string, company = W.first) => `/vat/companies/${company}/${path}`;
  const fee = (over: Partial<ChannelEntry>): ChannelEntry => ({
    transactionRef: randomUUID(),
    line: 'fee:Commission',
    kind: 'fee',
    code: 'Commission',
    amount: -1_200,
    vat: null,
    orderRef: null,
    payoutRef: 'P-1',
    postedAt: new Date('2026-05-10T10:00:00Z'),
    ...over,
  });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    const keyring = parseKeyring('secrets', generateKekLine(1));
    channels = new ChannelFinanceRepository(db.db);
    finance = new FinanceRepository(db.db, { dataKeys: new WorkspaceDataKeys(keyring) });
    const payroll = new PayrollRepository(db.db);
    const transfers = new TransferRepository(db.db, { render: renderTransferRecord });
    store = new EncryptedLocalFileStore({
      root,
      keys: new FileKeyStore(root, keyring),
      metadata: new FileRepository(db.db),
    });
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Finance figures' });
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
    W.second = await company('Second');
    for (const [id, tab, companyIds] of [
      [W.finance, 'finance', [W.first, W.second]],
      [W.single, 'finance', [W.first]],
      [W.sales, 'sales-profit', [W.first, W.second]],
    ] as const) {
      await tenancy.run({ workspaceId: W.id, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs: [tab],
          companyIds: [...companyIds],
        });
      });
    }
    W.amazon = await inW((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: W.first,
        provider: 'amazon',
        displayName: 'Amazon UK',
      }),
    );
    const amazon = { channelAccountId: W.amazon, companyId: W.first, provider: 'amazon' as const };
    const paid = new Date('2026-05-14T10:00:00Z');
    await inW(async (c) => {
      await channels.storeEntries(
        c,
        amazon,
        wholeTransactions([
          fee({}),
          fee({ line: 'sale:S', kind: 'sale', code: 'S', amount: 9_000 }),
        ]),
        paid,
      );
      await channels.storePayouts(
        c,
        amazon,
        [
          {
            payoutRef: 'P-1',
            state: 'paid',
            net: 7_800,
            opening: 0,
            periodFrom: new Date('2026-05-01T10:00:00Z'),
            periodTo: paid,
            paidAt: paid,
          },
        ],
        paid,
      );
      const made = await finance.createExpense(c, BY, {
        companyId: W.first,
        reason: 'The first company pays its own rent',
        supplier: { name: 'Łódź & Søn, Harbour' },
        category: { name: 'Rent' },
        invoiceDate: '2026-05-02',
        money: { basis: 'exclusive', amount: pence(10_000n), rateBp: 2_000 },
        invoiceNumber: '=1+1',
        notes: NOTE,
        status: 'unpaid',
      });
      expenseId = made.id;
      for (const state of ['clean', 'scanning'] as const) {
        const fileId = await store.put(c, {
          body: pdf,
          contentType: 'application/pdf',
          sizeBytes: pdf.length,
        });
        if (state === 'clean') await store.setState(c, fileId, state);
        await finance.addAttachment(c, BY, made.id, { fileId, filename: 'invoice.pdf' });
      }
      const employee = await payroll.createEmployee(c, BY, {
        companyId: W.first,
        name: 'Test Packer',
        reference: 'E1',
        role: 'Packer',
        workMode: 'onsite',
        startDate: '2026-01-01',
        active: true,
      });
      for (const month of ['2026-04', '2026-05'])
        await payroll.createPayroll(c, BY, {
          employeeId: employee.id,
          month,
          paymentDate: `${month}-28`,
          totalCost: 2_000n,
          netPaid: 1_500n,
        });
      await transfers.create(c, BY, {
        clientRef: randomUUID(),
        fromCompanyId: W.first,
        toCompanyId: W.second,
        type: 'fulfilment_service',
        date: '2026-05-20',
        description: 'Packing',
        lines: [
          { description: 'Boxes', net: 333n, vat: 'standard' },
          { description: 'Labour', net: 334n, vat: 'standard' },
        ],
      });
    });
    server = buildWebApp({
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      finance: {
        repo: finance,
        recurring: new RecurringRepository(db.db),
        payroll,
        importer: new ExpenseImporter(db.db),
        files: store,
        queue: { send: () => Promise.resolve(null) } as never,
        notifier: { resolve: () => Promise.resolve() } as never,
      },
      financeSources: { channels, transfers, ebayReady: () => Promise.resolve(false) },
      financeFigures: {
        figures: new FinanceFigureRepository(db.db),
        channels,
        transfers,
        finance,
        payroll,
        companies: new CompanyRepository(db.db),
        accounts: new ChannelAccountRepository(db.db),
        files: store,
        audit: new AuditLog(db.db),
      },
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('[XP-1][XP-3] all six reports, each for a company or combined', async () => {
    const payouts = await report(W.finance, `/reports/payouts?${RANGE}`);
    expect(payouts[0]?.slice(0, 4)).toEqual(['payout_id', 'company', 'channel', 'channel_account']);
    expect(payouts[1]?.join(' ')).toBe(
      'P-1 First amazon Amazon UK 01/05/2026 14/05/2026 90.00 0.00 -12.00 -2.00 0.00 0.00 0.00 78.00 14/05/2026',
    );

    const vatRows = await report(W.finance, `/reports/vat?${RANGE}&company_id=${W.first}`);
    const amounts = Object.fromEntries<unknown>(vatRows.slice(1).map((r) => [r[7] ?? '', r[9]]));
    expect(amounts).toMatchObject({
      'VAT on sales': '0.00',
      'VAT on transfers to other companies': '1.33',
      'VAT on expenses': '20.00',
      'VAT on channel fees': '2.00',
      'VAT owed': '1.33',
      'VAT claimed': '22.00',
      'To pay (negative: repaid by HMRC)': '-20.67',
    });
    expect(vatRows[1]?.slice(0, 6)).toEqual([
      ...['First', '01/04/2026', '30/06/2026', '01/04/2026', '30/06/2026', 'Not filed'],
    ]);
    // A range across two periods, for both companies: each period of each company.
    const wide = await report(W.finance, '/reports/vat?from=2026-06-15&to=2026-07-10');
    expect([...new Set(wide.slice(1).map((r) => r.slice(0, 5).join(' ')))]).toEqual([
      'First 01/04/2026 30/06/2026 15/06/2026 30/06/2026',
      'First 01/07/2026 30/09/2026 01/07/2026 10/07/2026',
      'Second 01/04/2026 30/06/2026 15/06/2026 30/06/2026',
      'Second 01/07/2026 30/09/2026 01/07/2026 10/07/2026',
    ]);

    const res = await send(W.finance, 'GET', `/reports/expenses?${RANGE}`);
    // What a spreadsheet could run is quoted, and the attachments have their names in the ZIP.
    expect(res.payload).toContain(`"Łódź & Søn, Harbour",,Rent,02/05/2026,,'=1+1,100.00,20%,20.00`);
    expect(res.payload.match(/2026-05-02_odz-s-n-harbour_[0-9a-f]{12}\.pdf/g)).toHaveLength(2);
    expect(res.payload).not.toContain(NOTE);

    const payroll = await report(W.finance, `/reports/payroll?from=2026-04-02&to=2026-05-31`);
    expect(payroll.slice(1).map((r) => r.slice(1, 7).join(' '))).toEqual([
      '05/2026 E1 Test Packer 28/05/2026 20.00 15.00',
      '05/2026  Total  20.00 15.00',
    ]);

    const transfers = await report(W.finance, `/reports/transfers?${RANGE}`);
    expect(transfers.slice(1).map((r) => r.join('|'))).toEqual([
      'ICT-00001|20/05/2026|Fulfilment service|First|Second|Packing|Boxes|3.33|Standard rate 20%|6.67|1.33|8.00|0',
      'ICT-00001|20/05/2026|Fulfilment service|First|Second|Packing|Labour|3.34|Standard rate 20%||||0',
    ]);

    const pnl = await report(W.finance, `/reports/profit-and-loss?${RANGE}&company_id=${W.first}`);
    const line = (name: string) =>
      pnl
        .find((r) => r[1] === name)
        ?.slice(2)
        .join(' ');
    expect(line('Channel fees')).toBe(' 10.00');
    expect(line('Advertising')).toBe(' Not connected');
    expect(line('Expenses')).toBe('Rent 100.00');
    expect(line('Payroll')).toBe(' 40.00');
    expect(line('Net profit')).toBe(' -143.33');
  });

  it('[XP-1][PERM-3] somebody with one company gets that company, and nothing of the other', async () => {
    const [, ...rows] = await report(W.single, `/reports/transfers?${RANGE}`);
    expect(rows.map((r) => r.join('|'))).toEqual([
      'ICT-00001|20/05/2026|Fulfilment service|First|Another company|||||6.67|1.33|8.00|',
    ]);
    const vatRows = await report(W.single, `/reports/vat?${RANGE}`);
    expect(new Set(vatRows.slice(1).map((r) => r[0]))).toEqual(new Set(['First']));
    for (const url of [
      `/reports/vat?${RANGE}&company_id=${W.second}`,
      `/reports/expenses?${RANGE}&company_id=${W.second}`,
      `/reports/transfers?${RANGE}&company_id=${W.second}`,
      `/profit-and-loss?${RANGE}&company_id=${W.second}`,
      `/expense-attachments?${RANGE}&company_id=${W.second}`,
      vat('periods', W.second),
      `/xero/companies/${W.second}/accounts`,
    ])
      expect([url, (await call(W.single, 'GET', url)).status]).toEqual([url, 404]);
  });

  it('[XP-1][SEC-2] the ZIP holds the scanned files under the names of the register', async () => {
    const res = await send(W.finance, 'GET', `/expense-attachments?${RANGE}`);
    expect([res.statusCode, res.headers['content-type']]).toEqual([200, 'application/zip']);
    const zip = res.rawPayload;
    expect(Number(res.headers['content-length'])).toBe(zip.length);
    expect(zip.readUInt16LE(zip.length - 12)).toBe(1);
    const nameLength = zip.readUInt16LE(26);
    const name = zip.toString('ascii', 30, 30 + nameLength);
    expect((await send(W.finance, 'GET', `/reports/expenses?${RANGE}`)).payload).toContain(name);
    const body = zip.subarray(30 + nameLength, 30 + nameLength + pdf.length);
    expect(body).toEqual(pdf);
    expect(zip.readUInt32LE(14)).toBe(crc32(pdf));
    const none = await call(W.finance, 'GET', '/expense-attachments?from=2026-07-01&to=2026-07-31');
    expect(none.status).toBe(404);
  });

  it('[XP-1] more than 200 MB of files is refused before a byte is sent', async () => {
    const owner = await inW((c) => finance.listAttachments(c, Q, 10));
    const spy = owner.map((f) => ({ ...f, state: 'clean' as const, sizeBytes: 120 * 1024 * 1024 }));
    const real = finance.listAttachments.bind(finance);
    finance.listAttachments = () => Promise.resolve(spy);
    try {
      const res = await call(W.finance, 'GET', `/expense-attachments?${RANGE}`);
      expect([res.status, res.body.code]).toEqual([413, 'payload_too_large']);
    } finally {
      finance.listAttachments = real;
    }
  });

  it('[XP-2] the Xero file waits for the setting and for a code on every line in use', async () => {
    const url = `/xero/companies/${W.first}/journals?${RANGE}`;
    expect((await call(W.admin, 'GET', url)).body.code).toBe('conflict');
    const on = await call(W.admin, 'PATCH', '/settings', { xero_journals: true });
    expect(on.body).toMatchObject({ xero_journals: true, cost_basis: 'cogs' });
    const missing = await call(W.admin, 'GET', url);
    expect([missing.status, missing.body.code]).toEqual([422, 'account_codes_missing']);
    expect(String(missing.body.detail)).toContain('Channel fees');
    expect(String(missing.body.detail)).toContain('Rent');
    const accounts = await call(W.admin, 'GET', `/xero/companies/${W.first}/accounts`);
    const { lines, categories } = accounts.body as unknown as {
      lines: { line: string }[];
      categories: { category_id: string }[];
    };
    const codes = await call(W.admin, 'PATCH', `/xero/companies/${W.first}/accounts`, {
      lines: lines.map((l, i) => ({ line: l.line, code: String(200 + i) })),
      categories: categories.map((c, i) => ({ category_id: c.category_id, code: `4${String(i)}` })),
    });
    expect(codes.status).toBe(200);
    const [header, ...rows] = await report(W.finance, url);
    expect(header?.slice(0, 6)).toEqual([
      ...['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount'],
    ]);
    // `"Subject MM/YYYY, Company"` holds a comma, so the narration is two cells of this split.
    const sums = new Map<string, number>();
    for (const r of rows) {
      expect(r[5]).toBe('No VAT');
      sums.set(r[0] ?? '', (sums.get(r[0] ?? '') ?? 0) + Math.round(Number(r[6]) * 100));
    }
    expect(sums.size).toBeGreaterThan(3);
    expect([...sums.values()].every((s) => s === 0)).toBe(true);
  });

  it('[XP-1][AUD-1] every file is in the audit log, with its kind and number of rows', async () => {
    const { items } = await inW((c) =>
      new AuditLog(db.db).list(c, { action: 'export.created' }, { limit: 50 }),
    );
    const kinds = new Set(items.map((e) => (e.after as { kind: string } | null)?.kind));
    for (const kind of [
      ...['finance_payouts', 'finance_vat', 'finance_expenses', 'finance_payroll'],
      ...['finance_transfers', 'finance_profit_and_loss'],
      ...['finance_expense_attachments', 'finance_xero_journals'],
    ])
      expect(kinds).toContain(kind);
  });

  it('[PERM-2][VQ-3] only an admin files, unlocks, or changes the cycle and the settings', async () => {
    const body = { ...Q, figures_key: '0'.repeat(64) };
    const reason = 'Not for somebody without the role';
    for (const [method, url, payload] of [
      ['POST', vat('file'), body],
      ['POST', vat('unlock'), { ...Q, reason }],
      ['PUT', vat('cycle'), { cycle: 'monthly' }],
      ['PATCH', '/settings', { cost_basis: 'purchases' }],
      ['PATCH', `/xero/companies/${W.first}/accounts`, { lines: [] }],
      [
        'PUT',
        `/settings/channel-vat/${W.amazon}`,
        { accounting: 'marketplace_accounts_for_vat', from: '2026-07-01' },
      ],
    ] as const)
      expect([url, (await call(W.finance, method, url, payload)).status]).toEqual([url, 403]);
  });

  it('[AT-17][VQ-1][VQ-3] confirm, file, get every kind of change refused, and unlock', async () => {
    const cycle = await call(W.admin, 'PUT', vat('cycle'), { cycle: 'stagger_1' });
    expect(cycle.body).toEqual({
      cycle: 'stagger_1',
      cycle_confirmed: true,
      applies_from: Q.from,
    });
    const seen = await call(W.finance, 'GET', vat(`settlement?${RANGE}`));
    expect(seen.body).toMatchObject({
      payable_pence: 133,
      claimable_pence: 2_200,
      settlement_pence: -2_067,
      from_filing: false,
      period: { state: 'open', due_on: '2026-08-07' },
    });
    const old = await call(W.admin, 'POST', vat('file'), { ...Q, figures_key: 'f'.repeat(64) });
    expect([old.status, old.body.code]).toEqual([409, 'figures_changed']);
    const key = { ...Q, figures_key: seen.body.figures_key };
    const filed = await call(W.admin, 'POST', vat('file'), key);
    expect(filed.body).toMatchObject({
      from_filing: true,
      settlement_pence: -2_067,
      period: { state: 'filed', filed_by_name: 'Admin' },
    });
    expect((await call(W.admin, 'POST', vat('file'), key)).body.code).toBe('conflict');

    const expense = {
      company_id: W.first,
      reason: 'The first company pays its own rent',
      supplier: { name: 'New Supplier' },
      category: { name: 'Rent' },
      invoice_date: '2026-06-01',
      money: { basis: 'inclusive', amount_pence: 100, vat_rate_bp: 2_000 },
      status: 'unpaid',
    };
    const stored = () =>
      readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('.bin')).length;
    const before = stored();
    const file = { filename: 'late.pdf', content_base64: pdf.toString('base64') };
    for (const [method, url, payload] of [
      ['POST', '/expenses', expense],
      ['PATCH', `/expenses/${expenseId}`, { invoice_date: '2026-07-01' }],
      ['PATCH', `/expenses/${expenseId}`, { carrier_invoice: true, notes: 'Marked late' }],
      ['DELETE', `/expenses/${expenseId}`, undefined],
      ['PUT', `/channel-invoices/${W.amazon}/2026-05`, { invoice_vat_pence: 1 }],
      [
        'POST',
        '/transfers',
        {
          client_ref: randomUUID(),
          from_company_id: W.second,
          to_company_id: W.first,
          type: 'other',
          transfer_date: '2026-06-30',
          description: 'Late',
          lines: [{ description: 'Late', net_pence: 1, vat_treatment: 'internal' }],
        },
      ],
      [
        'PUT',
        `/settings/channel-vat/${W.amazon}`,
        { accounting: 'marketplace_accounts_for_vat', from: '2026-06-30' },
      ],
    ] as const) {
      const res = await call(W.admin, method, url, payload);
      expect([url, res.status, res.body.code]).toEqual([url, 409, 'period_filed']);
    }
    expect(stored()).toBe(before);
    // ADR-115 (1): the bill is paid, unpaid, noted and gets another file, which nobody takes away.
    const at = `/expenses/${expenseId}`;
    const paid = await call(W.finance, 'POST', `${at}/paid`, { paid_date: '2026-07-20' });
    expect(paid.body).toMatchObject({ status: 'paid', paid_date: '2026-07-20' });
    const back = await call(W.finance, 'PATCH', at, { status: 'unpaid', notes: 'Bank refused it' });
    expect(back.body).toMatchObject({
      status: 'unpaid',
      paid_date: null,
      notes: 'Bank refused it',
    });
    const added = await call(W.finance, 'POST', `${at}/attachments`, file);
    expect([added.status, stored()]).toEqual([201, before + 1]);
    const gone = await call(W.finance, 'DELETE', `${at}/attachments/${String(added.body.id)}`);
    expect([gone.status, gone.body.code]).toEqual([409, 'period_filed']);
    expect((await call(W.finance, 'GET', vat(`settlement?${RANGE}`))).body).toEqual(filed.body);
    // IMP-3: the preview names the row, and nothing of the import is saved.
    const text = [
      'company,supplier,invoice_date,category,amount,amount_includes_vat,vat_rate,status',
      'First,Paper Co,2026-06-01,Rent,12.00,Y,20,Unpaid',
    ].join('\n');
    const preview = await call(W.finance, 'POST', '/imports/preview', { text, format: 'csv' });
    expect(preview.body).toMatchObject({
      can_commit: false,
      rows: [{ errors: [{ code: 'period_filed', column: 'invoice_date' }] }],
    });

    const reason = 'The accountant found a missing invoice';
    const short = await call(W.admin, 'POST', vat('unlock'), { ...Q, reason: 'too short' });
    expect(short.status).toBe(400);
    const open = await call(W.admin, 'POST', vat('unlock'), { ...Q, reason });
    expect(open.body).toMatchObject({
      from_filing: false,
      period: { state: 'open' },
      history: [
        { action: 'unlocked', reason, user_name: 'Admin' },
        { action: 'filed', reason: null },
      ],
    });
    expect((await call(W.admin, 'POST', '/expenses', expense)).status).toBe(201);
    const periods = await call(W.finance, 'GET', vat('periods'));
    expect(periods.body).toMatchObject({ cycle_confirmed: true, vat_number: 'GB123456789' });
    expect(periods.body.items.at(-1)).toMatchObject({ ...Q, state: 'open' });
  });

  it('[FIN-2][PL-3] rows behind a line, and the P&L combined and alone', async () => {
    const rows = await call(W.finance, 'GET', vat(`rows?${RANGE}&line=expenses_vat&limit=20`));
    expect(rows.body).toMatchObject({ total: 2, total_pence: 2_017 });
    expect(rows.body.items.map((r) => r.source)).toContainEqual({ kind: 'expense', id: expenseId });
    const all = await call(W.finance, 'GET', `/profit-and-loss?${RANGE}&compare=true`);
    expect(all.body).toMatchObject({
      transfers_removed_pence: 667,
      before: { from: '2026-01-01', to: '2026-03-31' },
      totals_before: { net_profit_pence: 0 },
    });
    const mine = await call(W.single, 'GET', `/profit-and-loss?${RANGE}`);
    expect(mine.body).toMatchObject({ company_ids: [W.first], transfers_removed_pence: 0 });
    const income = await call(
      W.single,
      'GET',
      `/profit-and-loss/rows?${RANGE}&line=transfer_income&limit=20`,
    );
    expect(income.body).toMatchObject({ total: 1, total_pence: 667 });
    expect(JSON.stringify(income.body)).not.toContain(W.second);
  });

  it('[PL-2][XP-1][EXP-1] the carrier-invoice mark is saved, and the P&L says what it left out', async () => {
    const bill = {
      company_id: W.first,
      reason: 'The first company buys its own labels',
      supplier: { name: 'Parcel Carrier' },
      category: { name: 'Postage & carriage' },
      invoice_date: '2026-05-31',
      money: { basis: 'exclusive', amount_pence: 4_200, vat_rate_bp: 2_000 },
      carrier_invoice: true,
    };
    const url = `/profit-and-loss?${RANGE}&company_id=${W.first}`;
    const was = (await call(W.finance, 'GET', url)).body;
    const made = await call(W.finance, 'POST', '/expenses', bill);
    expect(made.body).toMatchObject({ carrier_invoice: true, net_pence: 4_200 });
    const pnl = await call(W.finance, 'GET', url);
    expect(pnl.body).toMatchObject({
      totals: was.totals,
      carrier_invoices_left_out_pence: 4_200,
      stock_recharges_left_out: { income_pence: 0, expense_pence: 0 },
    });
    const rows = await call(
      W.finance,
      'GET',
      `/profit-and-loss/rows?${RANGE}&line=carrier_invoices&limit=20`,
    );
    expect(rows.body).toMatchObject({ total: 1, total_pence: 4_200 });
    const csv = await send(W.finance, 'GET', `/reports/profit-and-loss?${RANGE}`);
    expect(csv.payload).toContain('Left out,Carrier invoices for labels,,42.00');
    const id = String(made.body.id);
    const off = await call(W.finance, 'PATCH', `/expenses/${id}`, { carrier_invoice: false });
    expect(off.body.carrier_invoice).toBe(false);
    expect((await send(W.finance, 'DELETE', `/expenses/${id}`)).statusCode).toBe(204);
  });

  it('[PL-4] the P&L belongs to Finance: the Sales & Profit view does not open it', async () => {
    for (const url of [
      `/profit-and-loss?${RANGE}`,
      `/profit-and-loss/rows?${RANGE}&line=transfer_income&limit=20`,
      `/reports/profit-and-loss?${RANGE}`,
    ]) {
      expect([url, (await send(W.sales, 'GET', url)).statusCode]).toEqual([url, 403]);
      expect([url, (await send(W.finance, 'GET', url)).statusCode]).toEqual([url, 200]);
    }
  });

  it('[PL-2][FIN-5] settings are for the workspace; the marketplace setting starts on its day', async () => {
    const set = await call(W.admin, 'PUT', `/settings/channel-vat/${W.amazon}`, {
      accounting: 'marketplace_accounts_for_vat',
      from: '2026-07-01',
    });
    expect(set.body).toMatchObject({ since: '2026-07-01', next: null, company_id: W.first });
    const changed = await call(W.admin, 'PATCH', '/settings', {
      cost_basis: 'purchases',
      stock_recharge_suggestions: false,
    });
    expect(changed.body).toMatchObject({
      cost_basis: 'purchases',
      stock_recharge_suggestions: false,
      channel_vat: [{ channel_account_id: W.amazon, accounting: 'marketplace_accounts_for_vat' }],
    });
    expect((await call(W.single, 'GET', '/settings')).body).toEqual(changed.body);
    const range = 'from=2024-01-01&to=2026-12-31';
    expect((await call(W.finance, 'GET', `/profit-and-loss?${range}`)).status).toBe(400);
  });
});
