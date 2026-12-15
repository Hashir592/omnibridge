import { EXPENSE_IMPORT_COLUMNS, EXPENSE_IMPORT_MAX_ROWS } from '@omnibridge/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, IMPORT_PII_RULE, IMPORT_PROMPT } from './client/index.ts';
import { routeMetadataProblems } from './route.ts';
import {
  ATTACHMENT_BODY_LIMIT,
  ATTACHMENT_MAX_BYTES,
  commitExpenseImport,
  createExpense,
  EmployeeCreateSchema,
  EmployeeSchema,
  EmployeeUpdateSchema,
  financeRoutes,
  moveExpenseCompany,
  previewExpenseImport,
  SupplierSchema,
  uploadExpenseAttachment,
} from './routes/finance.ts';

const byId = new Map(financeRoutes.map((r) => [r.id as string, r]));
const COMPANY = '00000000-0000-4000-8000-000000000001';

/** PAY-3: data that is never stored for an employee, under the names a form would use. */
const FORBIDDEN_EMPLOYEE_KEYS = [
  'ni_number',
  'national_insurance_number',
  'bank_details',
  'sort_code',
  'account_number',
  'home_address',
  'address',
  'date_of_birth',
  'dob',
  'phone',
];

describe('the finance contract (M16)', () => {
  it('[FIN-2][PERM-3] every route is on the Finance tab; company data is company-scoped', () => {
    for (const route of financeRoutes) {
      expect(routeMetadataProblems(route), route.id).toEqual([]);
      expect(route.tab, route.id).toBe('finance');
      expect(route.auth, route.id).toBe('session');
    }
    const shared = [
      'listExpenseCategories',
      'listSuppliers',
      'createSupplier',
      'updateSupplier',
      'getSupplierBankDetails',
      'setSupplierBankDetails',
      'getExpenseImportTemplate',
    ];
    for (const route of financeRoutes) {
      expect(route.companyScoped, route.id).toBe(!shared.includes(route.id));
    }
  });

  it('[EXP-3] bank details have their own admin-only routes and never appear on a supplier', () => {
    for (const id of ['getSupplierBankDetails', 'setSupplierBankDetails']) {
      expect(byId.get(id)?.adminOnly, id).toBe(true);
    }
    for (const route of financeRoutes) {
      if (!route.id.includes('BankDetails')) expect(route.adminOnly, route.id).toBe(false);
    }
    expect(Object.keys(SupplierSchema.shape)).not.toContain('bank_details');
  });

  it('[PAY-3][USR-10] the employee record and forms have no field for forbidden data', () => {
    for (const key of FORBIDDEN_EMPLOYEE_KEYS) {
      expect(Object.keys(EmployeeSchema.shape)).not.toContain(key);
      const create = EmployeeCreateSchema.safeParse({
        name: 'PIIMARK-Employee',
        reference: 'E1',
        role: 'Packer',
        work_mode: 'onsite',
        start_date: '2026-01-05',
        [key]: 'x',
      });
      expect(create.success, key).toBe(false);
      expect(EmployeeUpdateSchema.safeParse({ [key]: 'x' }).success, key).toBe(false);
    }
    // USR-10: an employee is a record, never a user: nothing links it to a login.
    for (const key of ['user_id', 'email', 'password']) {
      expect(Object.keys(EmployeeSchema.shape)).not.toContain(key);
    }
  });

  it('[EXP-4] a move needs a typed reason of at least 10 characters', () => {
    const move = (reason: string) =>
      moveExpenseCompany.body.safeParse({ company_id: COMPANY, reason }).success;
    expect(move('')).toBe(false);
    expect(move('too short')).toBe(false);
    expect(move('Booked to the wrong company')).toBe(true);
    expect(moveExpenseCompany.body.safeParse({ company_id: COMPANY }).success).toBe(false);
  });

  it('[EXP-1] an expense takes a VAT basis, a rate in basis points and an optional VAT override', () => {
    const base = {
      supplier: { name: 'Packaging Co' },
      category: { name: 'Packaging & consumables' },
      invoice_date: '2026-12-01',
    };
    const ok = (money: object) => createExpense.body.safeParse({ ...base, money }).success;
    expect(ok({ basis: 'inclusive', amount_pence: 1200, vat_rate_bp: 2000 })).toBe(true);
    expect(ok({ basis: 'exclusive', amount_pence: 1000, vat_rate_bp: 2000, vat_pence: 199 })).toBe(
      true,
    );
    expect(ok({ basis: 'gross', amount_pence: 1200, vat_rate_bp: 2000 })).toBe(false);
    expect(ok({ basis: 'inclusive', amount_pence: 12.5, vat_rate_bp: 2000 })).toBe(false);
    expect(ok({ basis: 'inclusive', amount_pence: -1, vat_rate_bp: 2000 })).toBe(false);
    expect(ok({ basis: 'inclusive', amount_pence: 1200, vat_rate_bp: 10_001 })).toBe(false);
    // EXP-2: a supplier is picked by id or typed by name, not both.
    expect(
      createExpense.body.safeParse({
        ...base,
        supplier: { id: COMPANY, name: 'x' },
        money: { basis: 'inclusive', amount_pence: 1, vat_rate_bp: 0 },
      }).success,
    ).toBe(false);
  });

  it('[EXP-6] an upload carries at most 10 MB of base64 and declares a larger body limit', () => {
    const body = uploadExpenseAttachment.body;
    const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString('base64');
    expect(body.safeParse({ filename: 'a.pdf', content_base64: b64(1024) }).success).toBe(true);
    expect(
      body.safeParse({ filename: 'a.pdf', content_base64: b64(ATTACHMENT_MAX_BYTES) }).success,
    ).toBe(true);
    expect(
      body.safeParse({ filename: 'a.pdf', content_base64: b64(ATTACHMENT_MAX_BYTES + 3) }).success,
    ).toBe(false);
    expect(body.safeParse({ filename: 'a.pdf', content_base64: 'not base64!' }).success).toBe(
      false,
    );
    expect(uploadExpenseAttachment.bodyLimitBytes).toBe(ATTACHMENT_BODY_LIMIT);
  });

  it('[IMP-1] the longest text an import allows fits its body limit in any script', () => {
    const text = '件'.repeat(1_000_000);
    for (const route of [previewExpenseImport, commitExpenseImport]) {
      expect(route.body.safeParse({ text, format: 'tsv', drop_lines: [] }).success).toBe(true);
      const sent = Buffer.byteLength(JSON.stringify({ text, format: 'tsv', drop_lines: [] }));
      expect(route.bodyLimitBytes).toBeGreaterThan(sent);
    }
  });

  it('[IMP-2][IMP-4] the template columns are fixed and the prompt asks for exactly them', () => {
    expect(IMPORT_COLUMNS).toEqual([
      'company',
      'supplier',
      'supplier_vat_number',
      'invoice_number',
      'invoice_date',
      'due_date',
      'category',
      'description',
      'amount',
      'amount_includes_vat',
      'vat_rate',
      'vat_amount',
      'status',
      'paid_date',
    ]);
    expect(IMPORT_PROMPT).toContain(IMPORT_COLUMNS.join(','));
    expect(IMPORT_PROMPT.toLowerCase()).toContain('personal details of customers');
    expect(IMPORT_PII_RULE).toMatch(/^Never paste customer details/);
    expect(z.string().safeParse(IMPORT_PROMPT).success).toBe(true);
  });

  it('[IMP-2] the columns and row limit the browser shows are the ones the server checks', () => {
    expect([...IMPORT_COLUMNS]).toEqual([...EXPENSE_IMPORT_COLUMNS]);
    expect(IMPORT_MAX_ROWS).toBe(EXPENSE_IMPORT_MAX_ROWS);
  });
});
