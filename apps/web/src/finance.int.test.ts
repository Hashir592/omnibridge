import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addDays, londonDate, Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AuditLog,
  CompanyRepository,
  createMainDb,
  ExpenseImporter,
  FileRepository,
  FinanceRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  UserRepository,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { EncryptedLocalFileStore, FileKeyStore } from '@omnibridge/files';
import { createLogger } from '@omnibridge/logger';
import type { JobQueue } from '@omnibridge/queue';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildWebApp } from './app.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const PDF = Buffer.from('%PDF-1.7\n% a synthetic supplier invoice\n%%EOF\n');
const BANK = { account_name: 'Alder Trading', sort_code: '102030', account_number: '87654321' };

type Body = Record<string, unknown>;

/**
 * The T-1601 finance routes on real PostgreSQL: who may see which company's costs (PERM-3), the
 * expense form (EXP-1, EXP-4), admin-only bank details (EXP-3) and attachments (EXP-6).
 */
describe('finance routes (T-1601)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let server: ReturnType<typeof buildWebApp>;
  let store: EncryptedLocalFileStore;
  const root = mkdtempSync(join(tmpdir(), 'ob-finance-'));
  const linkKey = Buffer.alloc(32, 7);
  const logLines: string[] = [];
  const scans: string[] = [];
  const dailyRuns: string[] = [];
  let notifier: Notifier;
  const W = {
    id: randomUUID(),
    admin: randomUUID(),
    finance: randomUUID(),
    orders: randomUUID(),
    purchasing: '',
    second: '',
  };

  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const as = (userId: string) => ({
    ...sessionHeaders({ workspaceId: W.id, userId, sessionId: `s-${userId}` }),
    origin: APP,
  });
  const call = async (
    userId: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: object,
  ) => {
    const res = await server.inject({
      method,
      url: url.startsWith('/api') ? url : `/api/finance${url}`,
      headers: as(userId),
      ...(payload === undefined ? {} : { payload }),
    });
    return {
      status: res.statusCode,
      text: res.body,
      body: (res.body.startsWith('{') ? res.json<Body>() : {}) as Body & { id: string },
    };
  };
  const expense = (over: object = {}) => ({
    supplier: { name: 'Alder Trading' },
    category: { name: 'Rent' },
    invoice_date: '2026-12-01',
    money: { basis: 'inclusive', amount_pence: 12_000, vat_rate_bp: 2_000 },
    ...over,
  });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Finance routes' });
      await users.create(ctx, { id: W.admin, email: 'admin@example.test', name: 'Admin' });
      await members.add(ctx, { userId: W.admin, role: 'admin' });
    });
    const company = (name: string, purchasing: boolean) =>
      inW((c) =>
        new CompanyRepository(db.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: address,
          isPurchasingCompany: purchasing,
        }),
      );
    W.purchasing = await company('First', true);
    W.second = await company('Second', false);
    for (const [id, tabs] of [
      [W.finance, ['finance']],
      [W.orders, ['orders']],
    ] as const) {
      // The user as themselves (RLS allows no other id); their membership and ticks as the system.
      await tenancy.run({ workspaceId: W.id, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs,
          companyIds: [W.purchasing],
        });
      });
    }
    notifier = new Notifier({ store: new NotificationRepository(db.db) });
    const keyring = parseKeyring('secrets', generateKekLine(1));
    store = new EncryptedLocalFileStore({
      root,
      keys: new FileKeyStore(root, keyring),
      metadata: new FileRepository(db.db),
      linkKey,
    });
    server = buildWebApp({
      logger: createLogger({
        service: 'test',
        version: '0',
        level: 'debug',
        destination: {
          write: (line: string) => {
            logLines.push(line);
            return true;
          },
        },
      }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      files: { store, linkKey },
      finance: {
        repo: new FinanceRepository(db.db, { dataKeys: new WorkspaceDataKeys(keyring) }),
        recurring: new RecurringRepository(db.db),
        payroll: new PayrollRepository(db.db),
        importer: new ExpenseImporter(db.db),
        files: store,
        notifier,
        queue: {
          send: (
            job: { type: string },
            input: { idempotencyKey: string; payload: { file_id: string } },
          ) => {
            if (job.type === 'files.scan') scans.push(input.payload.file_id);
            else dailyRuns.push(`${job.type} ${input.idempotencyKey}`);
            return Promise.resolve(undefined);
          },
        } as unknown as Pick<JobQueue, 'send'>,
      },
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('[EXP-1][FIN-1] an expense keeps the typed side and its VAT; an edited VAT moves the other', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense({ due_date: '2026-12-31' }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      company_id: W.purchasing,
      supplier: { name: 'Alder Trading' },
      category: { name: 'Rent' },
      basis: 'inclusive',
      net_pence: 10_000,
      vat_pence: 2_000,
      gross_pence: 12_000,
      vat_edited: false,
      status: 'unpaid',
      attachment_count: 0,
    });
    const edited = await call(W.admin, 'PATCH', `/expenses/${made.body.id}`, {
      money: { basis: 'exclusive', amount_pence: 999, vat_rate_bp: 2_000, vat_pence: 199 },
      due_date: null,
    });
    expect(edited.body).toMatchObject({
      net_pence: 999,
      vat_pence: 199,
      gross_pence: 1_198,
      vat_edited: true,
      due_date: null,
    });
    const tooMuch = await call(
      W.admin,
      'POST',
      '/expenses',
      expense({
        money: { basis: 'inclusive', amount_pence: 100, vat_rate_bp: 2_000, vat_pence: 101 },
      }),
    );
    expect([tooMuch.status, tooMuch.body.code]).toEqual([400, 'validation_failed']);
  });

  it('[EXP-6] an invoice date past its 6 years is an error on that field', async () => {
    const res = await call(W.admin, 'POST', '/expenses', expense({ invoice_date: '2016-12-01' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'invoice_date' }],
    });
  });

  it('[EXP-1] marking an expense paid needs the date, and shows in its history', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense());
    const paid = await call(W.admin, 'POST', `/expenses/${made.body.id}/paid`, {
      paid_date: '2026-12-10',
    });
    expect(paid.body).toMatchObject({ status: 'paid', paid_date: '2026-12-10' });
    const noDate = await call(W.admin, 'POST', '/expenses', expense({ status: 'paid' }));
    expect([noDate.status, noDate.body.code]).toEqual([400, 'validation_failed']);
    const detail = await call(W.admin, 'GET', `/expenses/${made.body.id}`);
    expect(detail.body.history).toMatchObject([
      { action: 'paid', user_name: 'Admin' },
      { action: 'created', user_name: 'Admin' },
    ]);
  });

  it('[EXP-4] another company than the purchasing one, and a move, need a typed reason', async () => {
    const bare = await call(W.admin, 'POST', '/expenses', expense({ company_id: W.second }));
    expect([bare.status, bare.body.code]).toEqual([422, 'reason_required']);
    const made = await call(W.admin, 'POST', '/expenses', expense());
    const short = await call(W.admin, 'POST', `/expenses/${made.body.id}/move`, {
      company_id: W.second,
      reason: 'oops',
    });
    expect(short.status).toBe(400);
    const moved = await call(W.admin, 'POST', `/expenses/${made.body.id}/move`, {
      company_id: W.second,
      reason: 'Booked to the wrong company',
    });
    expect(moved.body.company_id).toBe(W.second);
    const again = await call(W.admin, 'POST', `/expenses/${made.body.id}/move`, {
      company_id: W.second,
      reason: 'Booked to the wrong company',
    });
    expect([again.status, again.body.code]).toEqual([409, 'conflict']);
  });

  it('[PERM-3][TEN-5] a child with Finance sees and changes only their own company’s costs', async () => {
    const theirs = await call(
      W.admin,
      'POST',
      '/expenses',
      expense({ company_id: W.second, reason: 'Second company’s rent' }),
    );
    const own = await call(W.finance, 'POST', '/expenses', expense());
    expect(own.status).toBe(201);
    const list = await call(W.finance, 'GET', '/expenses');
    const ids = (list.body.items as { id: string; company_id: string }[]).map((e) => e.company_id);
    expect(new Set(ids)).toEqual(new Set([W.purchasing]));
    for (const [method, url, body] of [
      ['GET', `/expenses/${theirs.body.id}`],
      ['PATCH', `/expenses/${theirs.body.id}`, { notes: 'mine now' }],
      ['DELETE', `/expenses/${theirs.body.id}`],
      ['GET', `/expenses?company_id=${W.second}`],
      [
        'POST',
        `/expenses/${own.body.id}/move`,
        { company_id: W.second, reason: 'To a company I lack' },
      ],
    ] as const) {
      const res = await call(W.finance, method, url, body);
      expect([method, url, res.status]).toEqual([method, url, 404]);
    }
  });

  it('[PERM-2] a child without the Finance tab reaches no finance route', async () => {
    for (const url of ['/expenses', '/suppliers', '/categories']) {
      expect((await call(W.orders, 'GET', url)).status).toBe(403);
    }
  });

  it('[EXP-3] bank details are for admins only, never in a list, and never in a log line', async () => {
    const made = await call(W.admin, 'POST', '/suppliers', { name: 'Birch Ltd' });
    expect(made.body).toMatchObject({ name: 'Birch Ltd', has_bank_details: false });
    const url = `/suppliers/${made.body.id}/bank-details`;
    const saved = await call(W.admin, 'PUT', url, { bank_details: BANK });
    expect(saved.body.has_bank_details).toBe(true);
    const read = await call(W.admin, 'GET', url);
    expect(read.body).toEqual({ bank_details: { ...BANK, iban: null } });
    expect((await call(W.finance, 'GET', url)).status).toBe(403);
    expect((await call(W.finance, 'PUT', url, { bank_details: null })).status).toBe(403);
    const list = await call(W.finance, 'GET', '/suppliers?q=bir');
    expect(list.body.items).toMatchObject([{ name: 'Birch Ltd', has_bank_details: true }]);
    expect(list.text + logLines.join('')).not.toMatch(/102030|87654321/);
    const bad = await call(W.admin, 'PUT', url, {
      bank_details: { ...BANK, sort_code: '10-20-99' },
    });
    expect(bad.status).toBe(400);
    expect(logLines.join('')).not.toContain('10-20-99');
  });

  it('[EXP-2] suppliers and categories typed once are offered after that; system ones never', async () => {
    const made = await call(
      W.admin,
      'POST',
      '/expenses',
      expense({ supplier: { name: 'Cedar & Co' }, category: { name: 'Van hire' } }),
    );
    const categories = await call(W.finance, 'GET', '/categories');
    expect(categories.body.items).toEqual(
      expect.arrayContaining([
        { ...(made.body.category as object), system: false },
        expect.objectContaining({ name: 'Payroll', system: true }),
      ]),
    );
    const found = await call(W.admin, 'GET', '/suppliers?q=CEDAR');
    expect(found.body).toMatchObject({ total: 1, items: [made.body.supplier] });
    const payroll = await call(
      W.admin,
      'POST',
      '/expenses',
      expense({ category: { name: 'payroll' } }),
    );
    expect([payroll.status, payroll.body.code]).toEqual([400, 'validation_failed']);
    const twice = await call(W.admin, 'POST', '/suppliers', { name: 'cedar & co' });
    expect([twice.status, twice.body.code]).toEqual([409, 'conflict']);
  });

  it('[EXP-6] a file is checked by content, unreadable until clean, and refused when infected', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense());
    const url = `/expenses/${made.body.id}/attachments`;
    const upload = (filename: string, bytes: Buffer) =>
      call(W.admin, 'POST', url, { filename, content_base64: bytes.toString('base64') });

    for (const [name, bytes] of [
      ['invoice.pdf', Buffer.from('MZ not a pdf at all')],
      ['invoice.png', PDF],
      ['invoice.html', Buffer.from('<script>alert(1)</script>')],
    ] as const) {
      const res = await upload(name, bytes);
      expect([name, res.status, res.body.code]).toEqual([name, 415, 'unsupported_media_type']);
    }

    const clean = await upload('invoice.pdf', PDF);
    expect(clean.status).toBe(201);
    expect(clean.body).toMatchObject({
      filename: 'invoice.pdf',
      content_type: 'application/pdf',
      size_bytes: PDF.length,
      state: 'scanning',
    });
    const infected = await upload('other.pdf', PDF);
    expect(scans).toHaveLength(2);
    const link = (id: string) => call(W.admin, 'GET', `${url}/${id}/link`);
    const early = await link(clean.body.id);
    expect([early.status, early.body.code]).toEqual([409, 'file_not_ready']);

    await inW((c) => store.setState(c, scans[0] ?? '', 'clean'));
    await inW((c) => store.setState(c, scans[1] ?? '', 'infected'));
    expect((await link(infected.body.id)).status).toBe(409);
    const ready = await link(clean.body.id);
    expect(ready.status).toBe(200);
    const file = await call(W.admin, 'GET', String(ready.body.url));
    expect(file.text).toBe(PDF.toString());
    // The link is bound to the session that asked for it.
    expect((await call(W.finance, 'GET', String(ready.body.url))).status).toBe(403);

    const detail = await call(W.admin, 'GET', `/expenses/${made.body.id}`);
    expect(detail.body.attachments).toMatchObject([{ state: 'clean' }, { state: 'infected' }]);
    expect((await call(W.admin, 'DELETE', `${url}/${clean.body.id}`)).status).toBe(204);
    expect((await link(clean.body.id)).status).toBe(404);
  });

  it('[EXP-6] an upload that loses its expense half way leaves no file on disk', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense());
    const put = store.put.bind(store);
    // Another user deletes the expense while the bytes are being stored.
    const during = vi.spyOn(store, 'put').mockImplementationOnce(async (ctx, input) => {
      await call(W.admin, 'DELETE', `/expenses/${made.body.id}`);
      return put(ctx, input);
    });
    const before = scans.length;
    const res = await call(W.admin, 'POST', `/expenses/${made.body.id}/attachments`, {
      filename: 'invoice.pdf',
      content_base64: PDF.toString('base64'),
    });
    during.mockRestore();
    expect(res.status).toBe(404);
    const [fileId = ''] = scans.splice(before);
    expect(fileId).not.toBe('');
    const onDisk = readdirSync(root, { recursive: true }).map(String);
    expect(onDisk.filter((path) => path.includes(fileId))).toEqual([]);
  });

  it('[EXP-6] a 10 MB file fits and a larger one is refused', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense());
    const url = `/expenses/${made.body.id}/attachments`;
    const sized = (bytes: number) => Buffer.concat([PDF, Buffer.alloc(bytes - PDF.length, 0x20)]);
    const upload = (bytes: Buffer) =>
      call(W.admin, 'POST', url, {
        filename: 'big.pdf',
        content_base64: bytes.toString('base64'),
      });
    expect((await upload(sized(10 * 1024 * 1024))).status).toBe(201);
    const over = await upload(sized(10 * 1024 * 1024 + 1));
    expect([over.status, over.body.code]).toEqual([413, 'payload_too_large']);
    expect((await upload(sized(10 * 1024 * 1024 + 4))).status).toBe(400);
  });

  it('[FIN-2] the list carries the totals of every matching row', async () => {
    const name = { supplier: { name: 'Dogwood Ltd' } };
    await call(W.admin, 'POST', '/expenses', expense(name));
    await call(W.admin, 'POST', '/expenses', expense({ ...name, invoice_date: '2026-11-01' }));
    const all = await call(W.admin, 'GET', '/expenses?q=dogwood&limit=20');
    expect(all.body).toMatchObject({
      total: 2,
      totalCapped: false,
      totals: { net_pence: 20_000, vat_pence: 4_000, gross_pence: 24_000 },
    });
    const december = await call(W.admin, 'GET', '/expenses?q=dogwood&from=2026-12-01');
    expect(december.body).toMatchObject({ total: 1, totals: { gross_pence: 12_000 } });
  });

  it('[FIN-3] a deleted expense is gone from the list and kept in the audit log', async () => {
    const made = await call(W.admin, 'POST', '/expenses', expense({ invoice_number: 'DEL-1' }));
    expect((await call(W.admin, 'DELETE', `/expenses/${made.body.id}`)).status).toBe(204);
    expect((await call(W.admin, 'GET', `/expenses/${made.body.id}`)).status).toBe(404);
    const { items } = await inW((c) =>
      new AuditLog(db.db).list(c, { entityId: made.body.id }, { limit: 10 }),
    );
    expect(items.map((e) => [e.action, e.userId])).toEqual([
      ['finance.deleted', W.admin],
      ['finance.created', W.admin],
    ]);
    expect(items[0]?.before).toMatchObject({ invoice_number: 'DEL-1', gross_pence: 12_000 });
  });

  // ---- Recurring entries (REC-1 to REC-3) ------------------------------------------------------

  const today = () => londonDate(new Date());
  const template = (over: object = {}) => ({
    supplier: { name: 'Harbour Lettings' },
    category: { name: 'Rent' },
    money: { basis: 'inclusive', amount_pence: 120_000, vat_rate_bp: 2_000 },
    frequency: 'monthly',
    start_date: addDays(today(), 3),
    ...over,
  });

  it('[REC-1][REC-3] a template is added, edited, paused, resumed and ended; an ended one stays so', async () => {
    const made = await call(W.admin, 'POST', '/recurring', template({ due_after_days: 14 }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      company_id: W.purchasing,
      supplier: { name: 'Harbour Lettings' },
      net_pence: 100_000,
      vat_pence: 20_000,
      gross_pence: 120_000,
      frequency: 'monthly',
      next_date: addDays(today(), 3),
      due_after_days: 14,
      auto_paid: false,
      state: 'active',
    });
    const url = `/recurring/${made.body.id}`;
    const edited = await call(W.admin, 'PATCH', url, {
      money: { basis: 'exclusive', amount_pence: 200_000, vat_rate_bp: 0 },
      auto_paid: true,
    });
    expect(edited.body).toMatchObject({ gross_pence: 200_000, auto_paid: true, vat_rate_bp: 0 });
    expect((await call(W.admin, 'POST', `${url}/pause`)).body.state).toBe('paused');
    expect((await call(W.admin, 'GET', '/recurring?state=paused')).body).toMatchObject({
      total: 1,
      items: [{ id: made.body.id }],
    });
    expect((await call(W.admin, 'POST', `${url}/resume`)).body.state).toBe('active');
    const ended = await call(W.admin, 'POST', `${url}/end`);
    expect(ended.body).toMatchObject({ state: 'ended', next_date: null });
    const late = await call(W.admin, 'PATCH', url, { notes: 'late' });
    expect([late.status, late.body.code]).toEqual([409, 'conflict']);

    const backwards = await call(
      W.admin,
      'POST',
      '/recurring',
      template({ end_date: addDays(today(), 2) }),
    );
    expect(backwards.body).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'end_date' }],
    });
  });

  it('[REC-2] a template due today asks for its entry at once; a later one waits for the daily job', async () => {
    dailyRuns.length = 0;
    await call(W.admin, 'POST', '/recurring', template());
    expect(dailyRuns).toEqual([]);
    const now = await call(W.admin, 'POST', '/recurring', template({ start_date: today() }));
    expect(now.body.next_date).toBe(today());
    expect(dailyRuns).toEqual([expect.stringMatching(/^finance\.daily /)]);
  });

  // ---- Bill reminders (EXP-5) ------------------------------------------------------------------

  it('[EXP-5][NTF-1] a reminder clears once the bill is paid, deleted, moved or due on another day', async () => {
    const open = async (id: string) =>
      (
        await inW((c) =>
          new NotificationRepository(db.db).list(
            c,
            { userId: W.admin, tabs: 'all' },
            {},
            { limit: 100 },
          ),
        )
      ).items.some(
        (n) => n.type === 'finance.bill_due' && n.record.id === id && n.state !== 'resolved',
      );
    const reminded = async () => {
      const { body } = await call(
        W.admin,
        'POST',
        '/expenses',
        expense({ due_date: addDays(today(), -1) }),
      );
      // As the daily job does (apps/worker/src/finance.ts).
      await inW(async (c) => {
        const due = await new FinanceRepository(db.db, {
          dataKeys: new WorkspaceDataKeys(parseKeyring('secrets', generateKekLine(1))),
        }).takeBillReminders(c);
        expect(due.map((b) => b.id)).toContain(body.id);
        await notifier.raise(c, {
          type: 'finance.bill_due',
          record: { kind: 'expense', id: body.id },
          companyId: W.purchasing,
        });
      });
      expect(await open(body.id)).toBe(true);
      return body.id;
    };
    const kept = await reminded();
    await call(W.admin, 'PATCH', `/expenses/${kept}`, { notes: 'Asked them for a copy' });
    expect(await open(kept)).toBe(true);
    await call(W.admin, 'POST', `/expenses/${kept}/paid`, { paid_date: today() });
    expect(await open(kept)).toBe(false);

    const deleted = await reminded();
    await call(W.admin, 'DELETE', `/expenses/${deleted}`);
    expect(await open(deleted)).toBe(false);

    const later = await reminded();
    await call(W.admin, 'PATCH', `/expenses/${later}`, { due_date: addDays(today(), 30) });
    expect(await open(later)).toBe(false);

    const moved = await reminded();
    await call(W.admin, 'POST', `/expenses/${moved}/move`, {
      company_id: W.second,
      reason: 'Second bought this one',
    });
    expect(await open(moved)).toBe(false);
  });

  // ---- Import (IMP-1 to IMP-4) -----------------------------------------------------------------

  const COLUMNS = [
    'company',
    'supplier',
    'invoice_number',
    'invoice_date',
    'category',
    'amount',
    'amount_includes_vat',
    'vat_rate',
    'vat_amount',
    'status',
  ];
  const table = (...rows: string[][]) =>
    [COLUMNS, ...rows].map((cells) => cells.join('\t')).join('\n');
  const row = (company: string, invoice: string, vat: string) => [
    company,
    'Import Supplies',
    invoice,
    '2026-12-01',
    'Packaging',
    '120.00',
    'Y',
    '20',
    vat,
    'unpaid',
  ];

  it('[IMP-1][IMP-2] the template is a CSV with exactly the import columns', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/finance/imports/template',
      headers: as(W.finance),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const preview = await call(W.admin, 'POST', '/imports/preview', {
      text: res.body,
      format: 'csv',
    });
    // Every column is known and none is missing: all it lacks is rows.
    expect(preview.body).toMatchObject({
      header_errors: [{ code: 'no_rows', column: null }],
      rows: [],
      can_commit: false,
    });
  });

  it('[AT-20][IMP-3] the preview names each bad row; nothing is saved until they are dropped', async () => {
    const body = {
      text: table(row('First', 'IMP-1', '20.00'), row('First', 'IMP-2', '20.02')),
      format: 'tsv',
    };
    const preview = await call(W.admin, 'POST', '/imports/preview', body);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      kept_rows: 2,
      error_rows: 1,
      can_commit: false,
      needs_reason: false,
      rows: [
        { line: 2, company_id: W.purchasing, net_pence: 10_000, gross_pence: 12_000, errors: [] },
        { line: 3, errors: [{ code: 'vat_mismatch' }] },
      ],
    });
    const refused = await call(W.admin, 'POST', '/imports/commit', body);
    expect([refused.status, refused.body.code]).toEqual([422, 'import_has_errors']);
    expect((await call(W.admin, 'GET', '/expenses?q=import')).body.total).toBe(0);

    const saved = await call(W.admin, 'POST', '/imports/commit', { ...body, drop_lines: [3] });
    expect([saved.status, saved.body.created]).toEqual([201, 1]);
    // The same text again: the saved invoice is now a duplicate.
    const again = await call(W.admin, 'POST', '/imports/preview', { ...body, drop_lines: [3] });
    expect(again.body).toMatchObject({ rows: [{ errors: [{ code: 'duplicate_invoice' }] }, {}] });
  });

  it('[EXP-4][IMP-3] rows for another company need a typed reason', async () => {
    const body = { text: table(row('Second', 'IMP-9', '20.00')), format: 'tsv' };
    expect((await call(W.admin, 'POST', '/imports/preview', body)).body.needs_reason).toBe(true);
    const bare = await call(W.admin, 'POST', '/imports/commit', body);
    expect([bare.status, bare.body.code]).toEqual([422, 'reason_required']);
    const saved = await call(W.admin, 'POST', '/imports/commit', {
      ...body,
      reason: 'Second bought its own packaging',
    });
    expect(saved.status).toBe(201);
  });

  // ---- Employees and payroll (PAY-1 to PAY-5, USR-10) --------------------------------------------

  const person = (over: object = {}) => ({
    name: 'Sam Example',
    reference: 'E-001',
    role: 'Packer',
    work_mode: 'onsite',
    start_date: '2025-01-06',
    ...over,
  });

  it('[PAY-1][PAY-2] an employee and one payroll record a month, with totals', async () => {
    const e = await call(W.admin, 'POST', '/employees', person());
    expect(e.status).toBe(201);
    expect(e.body).toMatchObject({ company_id: W.purchasing, active: true, end_date: null });
    const twice = await call(W.admin, 'POST', '/employees', person());
    expect([twice.status, twice.body.code]).toEqual([409, 'conflict']);
    const pay = {
      employee_id: e.body.id,
      month: '2026-11',
      payment_date: '2026-11-28',
      total_cost_pence: 250_000,
      net_paid_pence: 190_000,
    };
    const p = await call(W.admin, 'POST', '/payroll', pay);
    expect(p.status).toBe(201);
    expect(p.body).toMatchObject({ month: '2026-11', employee: { name: 'Sam Example' } });
    expect((await call(W.admin, 'POST', '/payroll', pay)).status).toBe(409);
    const tooMuch = await call(W.admin, 'PATCH', `/payroll/${p.body.id}`, {
      net_paid_pence: 250_001,
    });
    expect(tooMuch.body).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'net_paid_pence' }],
    });
    const moved = await call(W.admin, 'PATCH', `/employees/${e.body.id}`, { company_id: W.second });
    expect([moved.status, moved.body.code]).toEqual([409, 'conflict']);
    const listed = await call(W.admin, 'GET', `/payroll?employee_id=${e.body.id}`);
    expect(listed.body).toMatchObject({
      total: 1,
      totals: { total_cost_pence: 250_000, net_paid_pence: 190_000 },
    });
    expect((await call(W.admin, 'DELETE', `/payroll/${p.body.id}`)).status).toBe(204);
    expect((await call(W.admin, 'GET', `/payroll?employee_id=${e.body.id}`)).body.total).toBe(0);
  });

  it('[PAY-3][USR-10] an employee form with forbidden data is refused, and nothing of it is kept', async () => {
    for (const extra of [
      { ni_number: 'QQ123456C' },
      { bank_details: BANK },
      { address: '1 Example Street' },
      { date_of_birth: '1990-01-01' },
      { phone: '01632960000' },
      { email: 'sam@example.test' },
    ]) {
      const res = await call(W.admin, 'POST', '/employees', person({ reference: 'X', ...extra }));
      expect([Object.keys(extra)[0], res.status]).toEqual([Object.keys(extra)[0], 400]);
    }
    expect((await call(W.admin, 'GET', '/employees?q=X')).body.total).toBe(0);
  });

  it('[PAY-5][PERM-3] a child without the Finance tab, or without the company, sees no payroll', async () => {
    const e = await call(
      W.admin,
      'POST',
      '/employees',
      person({ company_id: W.second, reference: 'S-001' }),
    );
    const p = await call(W.admin, 'POST', '/payroll', {
      employee_id: e.body.id,
      month: '2026-11',
      payment_date: '2026-11-28',
      total_cost_pence: 300_000,
      net_paid_pence: 200_000,
    });
    for (const url of ['/payroll', '/employees', '/recurring']) {
      expect([url, (await call(W.orders, 'GET', url)).status]).toEqual([url, 403]);
    }
    const seen = await call(W.finance, 'GET', '/payroll');
    expect(seen.text).not.toContain(e.body.id);
    expect((await call(W.finance, 'GET', '/employees?q=S-001')).body.total).toBe(0);
    expect((await call(W.finance, 'GET', `/payroll?company_id=${W.second}`)).status).toBe(404);
    const edit = await call(W.finance, 'PATCH', `/payroll/${p.body.id}`, { net_paid_pence: 1 });
    expect(edit.status).toBe(404);
    expect((await call(W.finance, 'DELETE', `/payroll/${p.body.id}`)).status).toBe(404);
  });
});
