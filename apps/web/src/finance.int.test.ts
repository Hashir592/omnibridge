import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AuditLog,
  CompanyRepository,
  createMainDb,
  FileRepository,
  FinanceRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
        files: store,
        queue: {
          send: (_job: unknown, input: { payload: { file_id: string } }) => {
            scans.push(input.payload.file_id);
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
});
