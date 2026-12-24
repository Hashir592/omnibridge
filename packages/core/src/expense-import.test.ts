import { describe, expect, it } from 'vitest';
import {
  checkExpenseImport,
  EXPENSE_IMPORT_COLUMNS,
  importAmountKey,
  importInvoiceKey,
  type ImportLookups,
} from './expense-import.ts';

const ALPHA = '00000000-0000-4000-8000-0000000000a1';
const HEADER = EXPENSE_IMPORT_COLUMNS.join(',');
const lookups = (extra: Partial<ImportLookups> = {}): ImportLookups => ({
  companies: new Map([['alpha trading', ALPHA]]),
  systemCategories: new Set(['payroll', 'intercompany']),
  existingInvoices: new Set(),
  existingAmounts: new Set(),
  filed: [],
  today: '2026-12-15',
  ...extra,
});

/** A valid row, with any column replaced. */
function row(over: Partial<Record<(typeof EXPENSE_IMPORT_COLUMNS)[number], string>> = {}): string {
  const base: Record<string, string> = {
    company: 'Alpha Trading',
    supplier: 'Box Supplies Ltd',
    supplier_vat_number: 'GB123456789',
    invoice_number: 'INV-1',
    invoice_date: '2026-11-30',
    due_date: '2026-12-30',
    category: 'Packaging & consumables',
    description: 'Boxes',
    amount: '120.00',
    amount_includes_vat: 'Y',
    vat_rate: '20',
    vat_amount: '20.00',
    status: 'Unpaid',
    paid_date: '',
    ...over,
  };
  return EXPENSE_IMPORT_COLUMNS.map((c) => {
    const v = base[c] ?? '';
    return v.includes(',') ? `"${v}"` : v;
  }).join(',');
}
const csv = (...rows: string[]) => [HEADER, ...rows].join('\n');
const check = (text: string, l = lookups(), dropLines: number[] = []) =>
  checkExpenseImport({ text, format: 'csv', dropLines }, l);
const codes = (issues: readonly { code: string; column: string | null }[]) =>
  issues.map((i) => `${i.code}:${i.column ?? ''}`);

describe('supplier invoice import (IMP-1 to IMP-3, AT-20)', () => {
  it('[IMP-3] a valid row is read into pence, basis points and ISO days', () => {
    const p = check(csv(row()));
    expect(p.headerErrors).toEqual([]);
    expect(p.canCommit).toBe(true);
    expect(p.rows[0]).toMatchObject({
      line: 2,
      kept: true,
      companyId: ALPHA,
      supplier: 'Box Supplies Ltd',
      invoiceDate: '2026-11-30',
      basis: 'inclusive',
      rateBp: 2000,
      net: 10_000n,
      vat: 2_000n,
      gross: 12_000n,
      vatEdited: false,
      status: 'unpaid',
      errors: [],
      warnings: [],
    });
  });

  it('[AT-20][IMP-3] refuses a row whose VAT is more than £0.01 from gross = net + VAT', () => {
    const p = check(
      csv(
        row({ vat_amount: '20.02', invoice_number: 'A' }),
        row({ vat_amount: '20.01', invoice_number: 'B' }),
        row({
          amount: '100.00',
          amount_includes_vat: 'N',
          vat_amount: '19.98',
          invoice_number: 'C',
        }),
        row({ amount: '10.00', vat_amount: '10.01', vat_rate: '100', invoice_number: 'D' }),
      ),
    );
    expect(codes(p.rows[0]?.errors ?? [])).toEqual(['vat_mismatch:vat_amount']);
    // Within a penny: the invoice's VAT is kept and the sum still adds up exactly.
    expect(p.rows[1]).toMatchObject({ errors: [], vat: 2_001n, net: 9_999n, gross: 12_000n });
    expect(p.rows[1]?.vatEdited).toBe(true);
    expect(codes(p.rows[2]?.errors ?? [])).toEqual(['vat_mismatch:vat_amount']);
    expect(codes(p.rows[3]?.errors ?? [])).toEqual(['vat_mismatch:vat_amount']);
    expect(p.canCommit).toBe(false);
    expect(p.errorRows).toBe(3);
  });

  it('[AT-20][IMP-3] flags a duplicate supplier + invoice number, in the file or already saved', () => {
    const inFile = check(csv(row(), row({ amount: '60.00', vat_amount: '' })));
    expect(inFile.rows[0]?.errors).toEqual([]);
    expect(codes(inFile.rows[1]?.errors ?? [])).toEqual(['duplicate_invoice:invoice_number']);
    expect(inFile.canCommit).toBe(false);

    const saved = check(
      csv(row({ supplier: 'BOX SUPPLIES LTD', invoice_number: 'inv-1' })),
      lookups({ existingInvoices: new Set([importInvoiceKey('Box Supplies Ltd', 'INV-1')]) }),
    );
    expect(codes(saved.rows[0]?.errors ?? [])).toEqual(['duplicate_invoice:invoice_number']);
  });

  it('[IMP-3] same supplier, date and amount is a possible duplicate: a warning, not an error', () => {
    const p = check(csv(row({ invoice_number: '' }), row({ invoice_number: '' })), lookups());
    expect(p.rows[0]?.warnings).toEqual([]);
    expect(codes(p.rows[1]?.warnings ?? [])).toEqual(['possible_duplicate:']);
    expect(p.canCommit).toBe(true);
    const saved = check(
      csv(row({ invoice_number: '' })),
      lookups({
        existingAmounts: new Set([importAmountKey('box supplies ltd', '2026-11-30', 12_000n)]),
      }),
    );
    expect(codes(saved.rows[0]?.warnings ?? [])).toEqual(['possible_duplicate:']);
  });

  it('[IMP-3] required fields, date formats, unknown company and bad values are row errors', () => {
    const p = check(
      csv(
        row({ supplier: '', invoice_date: '31/11/2026', invoice_number: 'E1' }),
        row({ company: 'Nobody Ltd', invoice_number: 'E2' }),
        row({ amount: '12.345', amount_includes_vat: 'maybe', invoice_number: 'E3' }),
        row({ vat_rate: '101', status: 'Sent', invoice_number: 'E4' }),
        row({ status: 'Paid', paid_date: '', invoice_number: 'E5' }),
        row({ category: 'Payroll', invoice_number: 'E6' }),
        row({ invoice_date: '30/11/2026', due_date: '2026-12-30', invoice_number: 'E7' }),
      ),
    );
    expect(codes(p.rows[0]?.errors ?? [])).toEqual([
      'required:supplier',
      'invalid_date:invoice_date',
    ]);
    expect(codes(p.rows[1]?.errors ?? [])).toEqual(['unknown_company:company']);
    expect(codes(p.rows[2]?.errors ?? [])).toEqual([
      'invalid_amount:amount',
      'invalid_flag:amount_includes_vat',
    ]);
    expect(codes(p.rows[3]?.errors ?? [])).toEqual([
      'invalid_rate:vat_rate',
      'invalid_status:status',
    ]);
    expect(codes(p.rows[4]?.errors ?? [])).toEqual(['required:paid_date']);
    expect(codes(p.rows[5]?.errors ?? [])).toEqual(['system_category:category']);
    // DD/MM/YYYY is read too.
    expect(p.rows[6]).toMatchObject({ errors: [], invoiceDate: '2026-11-30' });
  });

  it('[IMP-3][FIN-1] a total over £10,000,000 is a row error, also when only the VAT takes it there', () => {
    const p = check(
      csv(
        row({
          amount: '9500000.00',
          amount_includes_vat: 'N',
          vat_amount: '',
          invoice_number: 'A',
        }),
        row({ amount: '10000000.00', vat_amount: '', invoice_number: 'B' }),
      ),
    );
    expect(codes(p.rows[0]?.errors ?? [])).toEqual(['invalid_amount:amount']);
    expect(p.rows[0]?.gross).toBeNull();
    expect(p.rows[1]?.errors).toEqual([]);
  });

  it('[IMP-3] a supplier VAT number the form would refuse is a row error', () => {
    const p = check(csv(row({ supplier_vat_number: '-' }), row({ supplier_vat_number: '' })));
    expect(codes(p.rows[0]?.errors ?? [])).toEqual(['invalid_vat_number:supplier_vat_number']);
    expect(codes(p.rows[1]?.errors ?? [])).not.toContain('invalid_vat_number:supplier_vat_number');
  });

  it('[IMP-3][EXP-6] an invoice past its 6 years is a row error: it would be deleted the next day', () => {
    const p = check(
      csv(
        row({ invoice_date: '15/12/2020', invoice_number: 'A' }),
        row({ invoice_date: '16/12/2020', invoice_number: 'B' }),
      ),
    );
    expect(codes(p.rows[0]?.errors ?? [])).toEqual(['too_old:invoice_date']);
    expect(p.rows[1]?.errors).toEqual([]);
  });

  it('[IMP-3] a dropped row is shown but not saved, and dropping every bad row allows saving', () => {
    const p = check(csv(row(), row({ vat_amount: '30.00', invoice_number: 'X' })), lookups(), [3]);
    expect(p.rows[1]?.kept).toBe(false);
    expect(p.keptRows).toBe(1);
    expect(p.errorRows).toBe(0);
    expect(p.canCommit).toBe(true);
    expect(check(csv(row()), lookups(), [2]).canCommit).toBe(false);
  });

  it('[VQ-3][IMP-3] names every row on a day of a period its company has filed', () => {
    const filed = [{ companyId: ALPHA, from: '2026-07-01', to: '2026-09-30' }];
    const rows = ['2026-06-30', '2026-07-01', '2026-09-30', '2026-10-01'].map((day, i) =>
      row({ invoice_date: day, invoice_number: `F${String(i)}` }),
    );
    const p = check(csv(...rows), lookups({ filed }));
    expect(p.rows.map((r) => codes(r.errors))).toEqual([
      [],
      ['period_filed:invoice_date'],
      ['period_filed:invoice_date'],
      [],
    ]);
    expect([p.errorRows, p.canCommit]).toEqual([2, false]);
    // Dropped, the rest can be saved. Another company's filing says nothing here.
    expect(check(csv(...rows), lookups({ filed }), [3, 4]).canCommit).toBe(true);
    const other = [
      { companyId: '00000000-0000-4000-8000-0000000000b2', from: '2026-01-01', to: '2026-12-31' },
    ];
    expect(check(csv(...rows), lookups({ filed: other })).canCommit).toBe(true);
  });

  it('[IMP-1] a pasted tab-separated table reads the same as the CSV', () => {
    const tsv = [HEADER, row()].map((l) => l.replaceAll(',', '\t')).join('\n');
    const p = checkExpenseImport({ text: tsv, format: 'tsv', dropLines: [] }, lookups());
    expect(p.canCommit).toBe(true);
    expect(p.rows[0]?.gross).toBe(12_000n);
  });

  it('[IMP-2] a missing or unknown column, an empty file or a broken quote is a header error', () => {
    expect(codes(check('company,supplier\nAlpha Trading,Box').headerErrors)).toContain(
      'missing_column:amount',
    );
    expect(codes(check(`${HEADER},colour\n${row()},red`).headerErrors)).toEqual([
      'unknown_column:colour',
    ]);
    expect(codes(check(HEADER).headerErrors)).toEqual(['no_rows:']);
    expect(codes(check(`${HEADER}\n"open`).headerErrors)).toEqual(['bad_csv:']);
    expect(check(HEADER).canCommit).toBe(false);
  });

  it('[IMP-3] more than 2,000 rows is refused as a whole', () => {
    const rows = Array.from({ length: 2_001 }, (_, i) => row({ invoice_number: `N${String(i)}` }));
    expect(codes(check(csv(...rows)).headerErrors)).toEqual(['too_many_rows:']);
  });
});
