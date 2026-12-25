// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { IMPORT_COLUMNS } from '@omnibridge/contract/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExpenseImportInput, PayrollRecordCreate, RecurringExpense } from '../../auth/api.ts';
import { previewImport, resetFinanceMock } from '../../mocks/financeApi.ts';
import { openLink } from './attachments.tsx';
import { expenseQuery } from './expenses.tsx';
import { issueText } from './import.tsx';
import { MoneyFields, ReferenceFields } from './parts.tsx';
import {
  EMPTY_MONEY,
  bankBody,
  calculatedVat,
  employeeBody,
  expenseBody,
  expensePatch,
  fieldErrors,
  fileProblem,
  historyValue,
  importFormat,
  isReasonRequired,
  moneyPreview,
  monthOptions,
  needsReason,
  payrollBody,
  payrollPatch,
  poundsToPence,
  recurringBody,
  recurringForm,
  recurringPatch,
  vatForSupplier,
  type ExpenseForm,
  type Names,
  type RecurringForm,
} from './rules.ts';

const app = vi.hoisted(() => ({ advertising: true }));
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({ session: { modules: { advertising: app.advertising } } }),
}));
afterEach(cleanup);

const CO = '0c0a1e9d-0000-4000-8000-000000000001';
const names: Names = {
  suppliers: [{ id: 'sup-1', name: 'Brightwell Ltd' }],
  categories: [
    { id: 'cat-1', name: 'Rent', system: false },
    { id: 'cat-2', name: 'Payroll', system: true },
  ],
};
const form = (over: Partial<ExpenseForm> = {}): ExpenseForm => ({
  companyId: CO,
  supplier: 'Brightwell Ltd',
  category: 'Rent',
  money: { ...EMPTY_MONEY, amount: '120.00' },
  invoiceNumber: '',
  supplierVat: '',
  notes: '',
  carrierInvoice: false,
  adInvoice: false,
  invoiceDate: '2026-12-01',
  dueDate: null,
  status: 'unpaid',
  paidDate: null,
  ...over,
});

describe('amounts', () => {
  it('[EXP-1] works VAT out of an inclusive amount and adds it to an exclusive one', () => {
    expect(
      moneyPreview({ basis: 'inclusive', amount: '120.00', rate: '20', vat: null }),
    ).toMatchObject({ net: 10_000, vat: 2_000, gross: 12_000 });
    expect(
      moneyPreview({ basis: 'exclusive', amount: '100', rate: '20', vat: null }),
    ).toMatchObject({ net: 10_000, vat: 2_000, gross: 12_000 });
  });

  it('[EXP-1] rounds VAT half up once, in whole pence', () => {
    // 2.5p rounds to 3p; 0.10 at 5% is 0.5p.
    expect(calculatedVat('exclusive', 50, 500)).toBe(3);
    expect(calculatedVat('exclusive', 10, 500)).toBe(1);
    expect(calculatedVat('exclusive', 9, 500)).toBe(0);
    expect(calculatedVat('inclusive', 100, 2_000)).toBe(17);
    // The largest amount the contract takes stays exact.
    expect(calculatedVat('inclusive', 1_000_000_000, 2_000)).toBe(166_666_667);
  });

  it('[EXP-1] a typed VAT moves the side that was not typed', () => {
    expect(
      moneyPreview({ basis: 'inclusive', amount: '120', rate: '20', vat: '19.99' }),
    ).toMatchObject({ net: 10_001, vat: 1_999, gross: 12_000, calculated: 2_000 });
    expect(
      moneyPreview({ basis: 'exclusive', amount: '100', rate: '20', vat: '20.01' }),
    ).toMatchObject({ net: 10_000, vat: 2_001, gross: 12_001 });
    expect(moneyPreview({ basis: 'inclusive', amount: '1', rate: '20', vat: '2' })).toBeNull();
  });

  it('[EXP-1] reads pounds by text only, up to the cap', () => {
    expect(poundsToPence('1.15')).toBe(115);
    expect(poundsToPence('£1,234.5')).toBe(123_450);
    expect(poundsToPence('10000000')).toBe(1_000_000_000);
    expect(poundsToPence('10000000.01')).toBeNull();
    for (const bad of ['', '-3', '1.234', '1,23', 'abc']) expect(poundsToPence(bad)).toBeNull();
  });

  it('[EXP-1] shows net, VAT and gross while typing, and offers the calculated VAT back', () => {
    render(
      <MoneyFields
        value={{ basis: 'inclusive', amount: '120', rate: '20', vat: '19.99' }}
        onChange={() => undefined}
        errors={{}}
      />,
    );
    expect(screen.getByLabelText('Amounts').textContent).toBe('Net£100.01VAT£19.99Gross£120.00');
    expect(screen.getByText(/calculated VAT is £20\.00/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use calculated' })).toBeTruthy();
  });
});

describe('the expense form', () => {
  it('[PL-2] an expense has one of the two marks at most', () => {
    const Host = ({ start }: { start: ExpenseForm }) => {
      const [f, set] = useState(start);
      return (
        <ReferenceFields
          value={f}
          onChange={(patch) => {
            set((old) => ({ ...old, ...patch }));
          }}
          errors={{}}
        />
      );
    };
    const box = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name });
    app.advertising = true;
    render(<Host start={form({ carrierInvoice: true })} />);
    fireEvent.click(box(/Amazon’s invoice for these adverts/));
    expect(box(/Amazon’s invoice/).checked).toBe(true);
    expect(box(/carrier’s invoice/).checked).toBe(false);
    fireEvent.click(box(/carrier’s invoice/));
    expect(box(/Amazon’s invoice/).checked).toBe(false);
    cleanup();
    // Without the module there are no advert reports; a mark that is there can still come off.
    app.advertising = false;
    render(<Host start={form()} />);
    expect(screen.queryByText(/Amazon’s invoice/)).toBeNull();
    cleanup();
    render(<Host start={form({ adInvoice: true })} />);
    expect(box(/Amazon’s invoice/).checked).toBe(true);
  });

  it('[EXP-1] sends a picked name by id, a typed one by name, and VAT only when typed', () => {
    const r = expenseBody(form({ supplier: ' brightwell  ltd ', category: 'Van hire' }), names);
    expect(r).toEqual({
      ok: true,
      body: {
        company_id: CO,
        supplier: { id: 'sup-1' },
        category: { name: 'Van hire' },
        money: { basis: 'inclusive', amount_pence: 12_000, vat_rate_bp: 2_000 },
        invoice_number: null,
        supplier_vat_number: null,
        notes: null,
        carrier_invoice: false,
        ad_invoice: false,
        invoice_date: '2026-12-01',
        due_date: null,
        status: 'unpaid',
        paid_date: null,
      },
    });
    const typed = expenseBody(
      form({ money: { ...EMPTY_MONEY, amount: '120', vat: '19.99' } }),
      names,
    );
    expect(typed.ok && typed.body.money.vat_pence).toBe(1_999);
  });

  it('[EXP-1] names every missing field, and a paid expense needs its date', () => {
    const r = expenseBody(
      form({
        companyId: null,
        supplier: '',
        category: '',
        invoiceDate: null,
        money: EMPTY_MONEY,
        status: 'paid',
      }),
      names,
    );
    expect(r.ok ? [] : Object.keys(r.errors).sort()).toEqual([
      'category',
      'company_id',
      'invoice_date',
      'money.amount_pence',
      'paid_date',
      'supplier',
    ]);
  });

  it('[EXP-1] never takes a category OmniBridge keeps for itself', () => {
    const r = expenseBody(form({ category: 'payroll' }), names);
    expect(r.ok ? null : r.errors.category).toMatch(/kept by OmniBridge/);
  });

  it('[EXP-4] an edit sends only what changed and never the company', () => {
    const before = form();
    const r = expensePatch(before, form({ companyId: 'other', notes: 'Corrected' }), names);
    expect(r).toEqual({ ok: true, body: { notes: 'Corrected' } });
    expect(expensePatch(before, form(), names)).toEqual({ ok: true, body: {} });
    const marked = expensePatch(before, form({ carrierInvoice: true }), names);
    expect(marked).toEqual({ ok: true, body: { carrier_invoice: true } });
    const other = expensePatch(form({ carrierInvoice: true }), form({ adInvoice: true }), names);
    expect(other).toEqual({ ok: true, body: { carrier_invoice: false, ad_invoice: true } });
    const unpaid = expensePatch(form({ status: 'paid', paidDate: '2026-12-02' }), before, names);
    expect(unpaid).toEqual({ ok: true, body: { status: 'unpaid', paid_date: null } });
  });

  it('[EXP-4] asks for a reason for any company but the purchasing one', () => {
    const companies = [
      { id: 'a', is_purchasing_company: true },
      { id: 'b', is_purchasing_company: false },
    ];
    expect(needsReason(companies, 'a')).toBe(false);
    expect(needsReason(companies, 'b')).toBe(true);
    expect(needsReason(companies, null)).toBe(false);
    expect(
      isReasonRequired({
        ok: false,
        status: 422,
        body: { code: 'reason_required' },
        retryAfter: undefined,
      }),
    ).toBe(true);
  });

  it('[EXP-4] history names a company the reader may see and no other', () => {
    const name = (id: string) => (id === CO ? 'Northfield Trading' : undefined);
    expect(historyValue('company_id', CO, name)).toBe('Northfield Trading');
    expect(historyValue('company_id', 'another company', name)).toBe('another company');
    expect(historyValue('company_id', 'b0b0', name)).toBe('another company');
    expect(historyValue('gross_pence', '12000', name)).toBe('£120.00');
    expect(historyValue('vat_rate_bp', '2000', name)).toBe('20%');
    expect(historyValue('paid_date', '2026-12-02', name)).toBe('02/12/2026');
    expect(historyValue('notes', null, name)).toBe('none');
  });

  it('[EXP-6] refuses a wrong or oversized file before sending it', () => {
    expect(fileProblem({ name: 'a.PDF', size: 10 * 1024 * 1024 })).toBeNull();
    expect(fileProblem({ name: 'a.pdf', size: 10 * 1024 * 1024 + 1 })).toMatch(/over 10 MB/);
    expect(fileProblem({ name: 'a.docx', size: 5 })).toMatch(/only PDF, JPG and PNG/);
    expect(fileProblem({ name: 'a.png', size: 0 })).toMatch(/empty/);
  });

  it('[EXP-6] follows only a web address', () => {
    expect(openLink('javascript:alert(1)')).toBe(false);
    expect(openLink('data:text/html,x')).toBe(false);
  });

  it('[EXP-1] puts a server field error on its field', () => {
    const errors = fieldErrors({
      ok: false,
      status: 400,
      retryAfter: undefined,
      body: {
        errors: [
          { location: 'body', path: 'supplier.name', message: 'Too long' },
          { location: 'body', path: 'money.vat_pence', message: 'The VAT is more than the total.' },
        ],
      },
    });
    expect(errors.supplier).toBe('Too long');
    expect(errors['money.vat_pence']).toBe('The VAT is more than the total.');
  });

  it('[EXP-5] the views ask the server for unpaid, overdue and paid', () => {
    expect(expenseQuery({ view: 'unpaid' }, CO)).toMatchObject({
      status: 'unpaid',
      company_id: CO,
    });
    expect(expenseQuery({ view: 'overdue' }, undefined)).toMatchObject({ overdue: 'true' });
    expect(expenseQuery({}, undefined).status).toBeUndefined();
  });
});

describe('the supplier VAT number', () => {
  const suppliers = [
    { name: 'Brightwell Ltd', vat_number: 'GB100200300' },
    { name: 'Ledgerly', vat_number: 'GB100255733' },
    { name: 'BoxRight Packaging', vat_number: null },
  ];
  const none = { supplier: '', vat: '' };
  const brightwell = { supplier: 'Brightwell Ltd', vat: 'GB100200300' };

  it('[EXP-1] comes with a known supplier and never stays behind for another one', () => {
    expect(vatForSupplier(suppliers, 'Brightwell Ltd', '', none)).toBe('GB100200300');
    expect(vatForSupplier(suppliers, 'Ledgerly', brightwell.vat, brightwell)).toBe('GB100255733');
    expect(vatForSupplier(suppliers, 'BoxRight Packaging', brightwell.vat, brightwell)).toBe('');
    expect(vatForSupplier(suppliers, 'Somebody New', brightwell.vat, brightwell)).toBe('');
  });

  it('[EXP-1] keeps a typed number, and brings a saved one back with its supplier', () => {
    expect(vatForSupplier(suppliers, 'Ledgerly', 'GB999999999', brightwell)).toBe('GB999999999');
    const saved = { supplier: 'Old Supplier', vat: 'GB111111111' };
    expect(vatForSupplier(suppliers, 'Old Supplie', saved.vat, saved)).toBe('');
    expect(vatForSupplier(suppliers, 'Old Supplier', '', saved)).toBe('GB111111111');
  });
});

describe('supplier bank details', () => {
  it('[EXP-3] strips spaces and dashes and checks the digits', () => {
    const r = bankBody({
      accountName: 'Example Ltd',
      sortCode: '00-00-10',
      accountNumber: '0000 0001',
      iban: '',
    });
    expect(r).toEqual({
      ok: true,
      body: {
        account_name: 'Example Ltd',
        sort_code: '000010',
        account_number: '00000001',
        iban: null,
      },
    });
    const bad = bankBody({ accountName: '', sortCode: '1', accountNumber: '2', iban: 'x' });
    expect(bad.ok ? 0 : Object.keys(bad.errors)).toHaveLength(4);
  });
});

describe('import', () => {
  const row = (over: Partial<Record<(typeof IMPORT_COLUMNS)[number], string>> = {}) => {
    const cells: Record<string, string> = {
      company: 'Northfield Trading',
      supplier: 'New Supplier',
      invoice_number: 'N-1',
      invoice_date: '2026-12-01',
      category: 'Rent',
      amount: '120.00',
      amount_includes_vat: 'Y',
      vat_rate: '20',
      status: 'Unpaid',
      ...over,
    };
    return IMPORT_COLUMNS.map((c) => cells[c] ?? '').join(',');
  };
  const check = (rows: string[], over: Partial<ExpenseImportInput> = {}) => {
    resetFinanceMock();
    return previewImport({
      text: [IMPORT_COLUMNS.join(','), ...rows].join('\n'),
      format: 'csv',
      drop_lines: [],
      ...over,
    });
  };

  it('[IMP-3] reads a pasted spreadsheet as tabs and anything else as CSV', () => {
    expect(importFormat('company\tsupplier\nA\tB, Ltd')).toBe('tsv');
    expect(importFormat('﻿company,supplier\nA,"tab\there"')).toBe('csv');
    expect(importFormat('')).toBe('csv');
  });

  it('[IMP-3] a row with an error blocks the save until it is dropped', () => {
    const rows = [row(), row({ invoice_number: 'N-2', vat_amount: '25.00' })];
    const p = check(rows);
    expect(p.can_commit).toBe(false);
    expect(p.rows[1]?.errors).toEqual([{ code: 'vat_mismatch', column: 'vat_amount' }]);
    const again = check(rows, { drop_lines: [3] });
    expect(again).toMatchObject({ can_commit: true, kept_rows: 1, error_rows: 0 });
  });

  it('[IMP-3] says each problem in words, naming the part when a column holds two', () => {
    expect(issueText({ code: 'vat_mismatch', column: 'vat_amount' })).toBe('VAT does not add up');
    expect(issueText({ code: 'required', column: 'paid_date' })).toBe('Paid date: Missing');
    expect(issueText({ code: 'too_long', column: 'description' })).toBe('Description: Too long');
    expect(issueText({ code: 'invalid_vat_number', column: 'supplier_vat_number' })).toBe(
      'VAT number: Not a VAT number',
    );
    expect(issueText({ code: 'too_old', column: 'invoice_date' })).toBe('Over 6 years old');
    expect(issueText({ code: 'period_filed', column: 'invoice_date' })).toBe('VAT period is filed');
    expect(issueText({ code: 'some_new_check', column: null })).toBe('Refused (some new check)');
  });

  it('[EXP-4] a kept row for another company than the purchasing one needs a reason', () => {
    const rows = [row(), row({ company: 'Harbour Goods', invoice_number: 'N-2' })];
    expect(check(rows)).toMatchObject({ can_commit: true, needs_reason: true });
    expect(check(rows, { drop_lines: [3] })).toMatchObject({ needs_reason: false });
  });

  it('[IMP-3] refuses a table without its columns before any row', () => {
    const p = check([], { text: 'company,colour\nA,B' });
    expect(p.can_commit).toBe(false);
    expect(p.header_errors.map((e) => e.column)).toContain('supplier');
    expect(p.header_errors).toContainEqual({ code: 'unknown_column', column: 'colour' });
  });
});

describe('recurring expenses', () => {
  const recurring: RecurringForm = {
    ...form(),
    frequency: 'monthly',
    startDate: '2027-01-01',
    endDate: null,
    dueAfter: '14',
    autoPaid: true,
  };

  it('[REC-1] sends every expense field with its schedule', () => {
    const r = recurringBody(recurring, names);
    expect(r.ok && r.body).toMatchObject({
      frequency: 'monthly',
      start_date: '2027-01-01',
      end_date: null,
      due_after_days: 14,
      auto_paid: true,
      supplier: { id: 'sup-1' },
    });
    const bad = recurringBody({ ...recurring, endDate: '2026-12-31', dueAfter: '366' }, names);
    expect(bad.ok ? [] : Object.keys(bad.errors).sort()).toEqual(['due_after_days', 'end_date']);
  });

  it('[REC-3] an edit never sends the company or the start date', () => {
    const r = recurringPatch(recurring, names);
    expect(r.ok && Object.keys(r.body)).not.toContain('company_id');
    expect(r.ok && Object.keys(r.body)).not.toContain('start_date');
  });

  it('[REC-1] opens a saved one with the amount as it was typed', () => {
    const saved = {
      basis: 'exclusive',
      net_pence: 10_000,
      vat_pence: 2_001,
      gross_pence: 12_001,
      vat_rate_bp: 2_000,
      vat_edited: true,
      supplier: { id: 'sup-1', name: 'Brightwell Ltd' },
      category: { id: 'cat-1', name: 'Rent' },
      due_after_days: null,
    } as RecurringExpense;
    expect(recurringForm(saved).money).toEqual({
      basis: 'exclusive',
      amount: '100.00',
      rate: '20',
      vat: '20.01',
    });
  });
});

describe('employees and payroll', () => {
  it('[PAY-1] [PAY-3] an employee holds exactly the allowed fields', () => {
    const r = employeeBody({
      companyId: CO,
      name: 'Asha Example',
      reference: 'E-001',
      role: 'Packer',
      workMode: 'onsite',
      startDate: '2026-01-05',
      endDate: null,
      active: true,
    });
    expect(r.ok && Object.keys(r.body).sort()).toEqual([
      'active',
      'company_id',
      'end_date',
      'name',
      'reference',
      'role',
      'start_date',
      'work_mode',
    ]);
  });

  it('[PAY-2] net paid is never more than the total cost, and an edit keeps the employee', () => {
    const f = {
      employeeId: 'emp-1',
      month: '2026-11',
      paymentDate: '2026-11-28',
      totalCost: '2450.00',
      netPaid: '2450.01',
      providerReference: '',
    };
    const bad = payrollBody(f);
    expect(bad.ok ? null : bad.errors.net_paid_pence).toMatch(/more than the total cost/);
    const ok = payrollBody({ ...f, netPaid: '1,980.00' });
    expect(ok.ok && ok.body.net_paid_pence).toBe(198_000);
    expect(payrollPatch((ok as { body: PayrollRecordCreate }).body)).not.toHaveProperty(
      'employee_id',
    );
  });

  it('[PAY-2] the month filter runs back 24 months and keeps an older one in use', () => {
    const months = monthOptions('2026-01-31', '2020-03');
    expect(months.slice(0, 2).map((m) => m.value)).toEqual(['2026-01', '2025-12']);
    expect(months).toHaveLength(25);
    expect(months.at(-1)?.value).toBe('2020-03');
  });
});
