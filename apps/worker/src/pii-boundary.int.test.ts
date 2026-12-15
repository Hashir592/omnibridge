import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  CompanyRepository,
  createMainDb,
  createQueues,
  FileRepository,
  FinanceRepository,
  JobRecordRepository,
  migrateMain,
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { defineJob, JobQueue } from '@omnibridge/queue';
import {
  PII_MARKER,
  scanDatabaseForMarkers,
  scanTextForMarkers,
  startRoleCluster,
  type RoleCluster,
} from '@omnibridge/testkit';
import { VaultClient } from '@omnibridge/vault-client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startTestVault, type TestVault } from '../../pii-vault/src/testing.ts';
import { createWorkerBoss } from './heartbeat.ts';

// AT-9 harness for T-0402 (invariants 7 and 7a): a full ingest → queue → read cycle across the
// PII boundary leaves no marker in db-main (app and pgboss schemas, job records) or in any log.

const piiJob = defineJob({
  type: 'test.pii_label',
  payload: z.object({ pii_ref: z.uuid() }).strict(),
});

describe('PII boundary marker scan [AT-9][DP-8]', () => {
  let main: RoleCluster;
  let pii: RoleCluster;
  let db: MainDbHandle;
  let vault: TestVault;
  let queue: JobQueue;
  let stopBoss: () => Promise<void>;
  const logs: string[] = [];
  const logger = createLogger({
    service: 'test',
    version: '0',
    destination: { write: (line: string) => (logs.push(line), true) },
  });
  const ws = randomUUID();

  beforeAll(async () => {
    [main, pii] = await Promise.all([
      startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']),
      startRoleCluster('db-pii', 'omnibridge_pii', ['vault_owner', 'vault_app']),
    ]);
    await migrateMain(main.connection('ob_owner'));
    await createQueues(main.connection('ob_owner'), [piiJob]);
    vault = await startTestVault({
      owner: pii.connection('vault_owner'),
      app: pii.connection('vault_app'),
      logger,
      journalDir: mkdtempSync(join(tmpdir(), 'ob-journal-')),
    });
    db = createMainDb({ ...main.connection('ob_app'), max: 4 });
    await new Tenancy(db.db).run({ workspaceId: ws, companyIds: [] }, (ctx) =>
      new WorkspaceRepository(db.db).create(ctx, { name: 'Boundary test' }),
    );
    const boss = createWorkerBoss(main.connection('ob_app'), { monitorIntervalSeconds: 1 });
    boss.on('error', () => undefined);
    await boss.start();
    stopBoss = () => boss.stop({ graceful: false, close: true });
    queue = new JobQueue({
      boss,
      records: new JobRecordRepository(db.db),
      tenancy: new Tenancy(db.db),
      logger,
    });
  }, 300_000);

  afterAll(async () => {
    await stopBoss();
    await vault.close();
    await db.destroy();
    await Promise.all([main.container.stop(), pii.container.stop()]);
  }, 120_000);

  it('[AT-9][DP-8] ingest, queue and read leave no marker in db-main, the job tables or the logs', async () => {
    const web = new VaultClient({ baseUrl: vault.baseUrl, token: vault.tokens.web });
    const worker = new VaultClient({ baseUrl: vault.baseUrl, token: vault.tokens.worker });
    // Web: inbound PII goes to the vault inside the request; only the pii_ref goes on (7a).
    const { pii_ref } = await web.ingest({
      workspace_id: ws,
      kind: 'buyer_contact',
      channel_account_id: randomUUID(),
      subject_type: 'order',
      subject_id: 'boundary-order-1',
      fields: {
        name: `${PII_MARKER}Ada Boundary`,
        address_line1: `${PII_MARKER}1 Marker Lane`,
        postcode: 'PI1 1MK',
        email: `${PII_MARKER}ada@example.test`,
      },
    });
    const done = new Promise<number>((resolve) => {
      void queue.work(
        piiJob,
        async (job) => {
          const full = await worker.readFull({
            workspaceId: job.ctx.workspaceId,
            piiRef: job.payload.pii_ref,
            purpose: 'label',
          });
          // A label would be made from `full` here; the job result holds a count only.
          resolve(Object.keys(full.fields).length);
          return { labels: 1 };
        },
        { pollingIntervalSeconds: 0.5 },
      );
    });
    await queue.send(piiJob, {
      ctx: { workspaceId: ws, companyIds: [] },
      idempotencyKey: `label:${pii_ref}`,
      payload: { pii_ref },
    });
    expect(await done).toBe(4);
    const masked = await web.mask(ws, [pii_ref]);
    expect(masked.records[0]?.fields.name).toBe('P. B***');

    expect(await scanDatabaseForMarkers(main)).toEqual([]);
    expect(scanTextForMarkers(logs)).toEqual([]);
    // The scan is not vacuous: a marker planted in a job's key is found in both job tables.
    await queue.send(piiJob, {
      ctx: { workspaceId: ws, companyIds: [] },
      idempotencyKey: `${PII_MARKER}planted`,
      payload: { pii_ref },
    });
    const planted = (await scanDatabaseForMarkers(main)).map((h) => h.table);
    expect(planted).toContain('app.job_records');
    expect(planted.some((t) => t.startsWith('pgboss.'))).toBe(true);
  }, 120_000);

  it('[FIN-4] no finance record holds buyer data: every finance table is in use, with no marker and no link to a buyer or an order', async () => {
    const BY = { actor: { kind: 'system' as const } };
    const money = { basis: 'inclusive' as const, amount: pence(12_000n), rateBp: 2_000 };
    const names = { supplier: { name: 'Alder Trading' }, category: { name: 'Rent' } };
    const finance = new FinanceRepository(db.db, {
      dataKeys: new WorkspaceDataKeys(parseKeyring('secrets', generateKekLine(1))),
    });
    const payroll = new PayrollRepository(db.db);
    const tenancy = new Tenancy(db.db);
    const inWs = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId: ws }, fn);
    await inWs((ctx) =>
      new CompanyRepository(db.db).create(ctx, {
        legalName: 'First Ltd',
        tradingName: 'First',
        registeredAddress: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
        isPurchasingCompany: true,
      }),
    );
    const bill = { ...names, invoiceDate: '2026-12-01', money, status: 'unpaid' as const };
    await inWs(async (ctx) => {
      const made = await finance.createExpense(ctx, BY, bill);
      const fileId = randomUUID();
      await new FileRepository(db.db).insert(ctx, {
        id: fileId,
        contentType: 'application/pdf',
        sizeBytes: 10,
        keyVersion: 1,
        deleteAfter: null,
      });
      await finance.addAttachment(ctx, BY, made.id, { fileId, filename: 'invoice.pdf' });
      await new RecurringRepository(db.db).create(ctx, BY, {
        ...names,
        money,
        frequency: 'monthly',
        startDate: '2026-12-31',
        autoPaid: false,
      });
      const e = await payroll.createEmployee(ctx, BY, {
        name: 'Sam Example',
        reference: 'E-001',
        role: 'Packer',
        workMode: 'onsite',
        startDate: '2025-01-06',
        active: true,
      });
      await payroll.createPayroll(ctx, BY, {
        employeeId: e.id,
        month: '2026-11',
        paymentDate: '2026-11-28',
        totalCost: 250_000n,
        netPaid: 190_000n,
      });
    });
    // Buyer details typed into a note are refused with the whole change, by the audit log's check.
    await expect(
      inWs((ctx) =>
        finance.createExpense(ctx, BY, { ...bill, notes: `${PII_MARKER}Ada, 1 Marker Lane` }),
      ),
    ).rejects.toThrow(/PII/);

    const root = new pg.Client({ connectionString: main.container.getConnectionUri() });
    await root.connect();
    try {
      const { rows } = await root.query<{ table: string; columns: string[]; links: string[] }>(
        `SELECT c.relname AS table,
                ARRAY(SELECT a.attname::text FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
                ARRAY(SELECT f.confrelid::regclass::text FROM pg_constraint f
                       WHERE f.conrelid = c.oid AND f.contype = 'f') AS links
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'r'
            AND c.relname ~ '(expense|supplier|employee|payroll)' ORDER BY 1`,
      );
      expect(rows.map((r) => r.table)).toEqual([
        'employees',
        'expense_attachments',
        'expense_categories',
        'expenses',
        'payroll_records',
        'recurring_expenses',
        'suppliers',
      ]);
      for (const { table, columns, links } of rows) {
        const used = await root.query(`SELECT 1 FROM app.${table} LIMIT 1`);
        expect({ table, used: used.rowCount }).toEqual({ table, used: 1 });
        expect({
          table,
          buyer: columns.filter((c) => /pii|buyer|customer|order|email|phone|address/.test(c)),
          links: links.filter(
            (l) =>
              !/^app\.(workspaces|companies|data_keys|files|suppliers|employees|expense|recurring)/.test(
                l,
              ),
          ),
        }).toEqual({ table, buyer: [], links: [] });
      }
      const finances = new Set(rows.map((r) => `app.${r.table}`));
      const hits = (await scanDatabaseForMarkers(main)).map((h) => h.table);
      expect(hits.filter((t) => finances.has(t) || t === 'app.audit_events')).toEqual([]);
    } finally {
      await root.end();
    }
  }, 120_000);
});
