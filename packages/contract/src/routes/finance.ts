import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { IMPORT_MAX_ROWS } from '../finance-import.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';

/*
 * M16 Finance I (ADR-102): expenses, suppliers, categories, attachments, supplier-invoice import,
 * recurring entries, employees and payroll records (EXP-1 to EXP-7, REC-1 to REC-3, IMP-1 to IMP-4,
 * PAY-1 to PAY-6).
 *
 * - Expenses, their attachments, recurring templates, employees and payroll are company-scoped
 *   (ARCHITECTURE 6.1): Combined means the user's permitted companies only. Suppliers and
 *   categories are shared by the workspace.
 * - Money is integer pence with the VAT rate in basis points, and gross = net + VAT exactly
 *   (FIN-1, ADR-102 2). `amount_pence` is the gross on a VAT-inclusive entry and the net on a
 *   VAT-exclusive one; `vat_pence` overrides the calculated VAT to match the invoice.
 * - A supplier's bank details are encrypted, shown only to admins and never exported (EXP-3).
 * - No finance record holds buyer details (FIN-4). Employees never log in (USR-10), and the
 *   employee forms have no field for the data PAY-3 forbids: every body here is strict.
 */

const financeTab = {
  auth: 'session',
  tab: 'finance',
  adminOnly: false,
  companyScoped: true,
} as const;
/** Suppliers and categories are shared by the workspace (ADR-102 3). */
const financeShared = {
  auth: 'session',
  tab: 'finance',
  adminOnly: false,
  companyScoped: false,
} as const;
/** EXP-3: bank details are for admins only. */
const financeAdmin = {
  auth: 'session',
  tab: 'finance',
  adminOnly: true,
  companyScoped: false,
} as const;

const At = z.iso.datetime();
const Day = z.iso.date();
const Pence = z.number().int().min(0).max(1_000_000_000);
/** A sum over many rows, for list totals. */
const PenceTotal = z.number().int().min(0);
const BasisPoints = z.number().int().min(0).max(10_000);
const Name = z.string().trim().min(1).max(200);
const OptionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const NoBody = z.null();
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');
const Bool = z.enum(['true', 'false']);

/**
 * EXP-4: moving an expense to another company, or booking it to one other than the purchasing
 * company, needs a typed reason. It is kept in the audit history.
 */
export const FINANCE_REASON_MIN = 10;
const Reason = z.string().trim().min(FINANCE_REASON_MIN).max(500);

/** EXP-6: PDF, JPG or PNG, at most 10 MB, checked by content. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** The base64 text of the largest attachment. */
const ATTACHMENT_MAX_BASE64 = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;
/** The upload body: the base64 text plus a small JSON wrapper. */
export const ATTACHMENT_BODY_LIMIT = ATTACHMENT_MAX_BASE64 + 64 * 1024;

/**
 * ADR-115 (2): the carrier's own invoice for labels bought in OmniBridge. Its VAT is claimed like any
 * other; the P&L leaves its cost out, as the price of each label is in it already. Label it "The
 * carrier's invoice for labels bought in OmniBridge".
 */
const CarrierInvoice = z.boolean();

/**
 * ADR-116 (11): Amazon's own invoice for adverts whose reports OmniBridge holds. Its VAT is claimed
 * like any other; the P&L leaves its cost out from the first day of those reports, as `ad_spend` has
 * it already. Label it "Amazon's invoice for these adverts". An expense has one mark at most.
 */
const AdInvoice = z.boolean();
const oneMark = (b: { carrier_invoice?: boolean | undefined; ad_invoice?: boolean | undefined }) =>
  b.carrier_invoice !== true || b.ad_invoice !== true;
const ONE_MARK = { path: ['ad_invoice'], message: 'an expense has one mark at most' };

const ExpenseParams = z.object({ expenseId: z.uuid() });
const AttachmentParams = z.object({ expenseId: z.uuid(), attachmentId: z.uuid() });
const SupplierParams = z.object({ supplierId: z.uuid() });
const RecurringParams = z.object({ recurringId: z.uuid() });
const EmployeeParams = z.object({ employeeId: z.uuid() });
const PayrollParams = z.object({ payrollId: z.uuid() });

// ---- Shared shapes ---------------------------------------------------------------------------

/**
 * EXP-2: a supplier or category is picked from the list by id, or typed by name the first time.
 * A typed name that already exists (any case) is the existing one.
 */
export const NamedRefInputSchema = z
  .union([z.object({ id: z.uuid() }).strict(), z.object({ name: Name }).strict()])
  .meta({ id: 'NamedRefChoice' });

export const NamedRefSchema = z.object({ id: z.uuid(), name: z.string() }).meta({ id: 'NamedRef' });

/** EXP-1: the VAT-inclusive / VAT-exclusive toggle. */
export const VatBasisSchema = z.enum(['inclusive', 'exclusive']).meta({ id: 'VatBasis' });

/** EXP-1, ADR-102 (2): the amount as typed, its basis and rate, and an optional VAT override. */
export const ExpenseMoneyInputSchema = z
  .object({
    basis: VatBasisSchema,
    /** The gross when `basis` is inclusive, the net when exclusive. */
    amount_pence: Pence,
    vat_rate_bp: BasisPoints,
    /** The VAT on the invoice, when it differs from the calculated amount; the other side follows. */
    vat_pence: Pence.nullable().optional(),
  })
  .strict()
  .meta({ id: 'ExpenseMoney' });

const moneyFields = {
  basis: VatBasisSchema,
  net_pence: Pence,
  vat_pence: Pence,
  gross_pence: Pence,
  vat_rate_bp: BasisPoints,
  /** The VAT was typed to match the invoice rather than calculated. */
  vat_edited: z.boolean(),
};

export const ExpenseStatusSchema = z.enum(['unpaid', 'paid']).meta({ id: 'ExpenseStatus' });

/** One change in a finance record's history (FIN-3): values as text, never bank details. */
export const FinanceHistoryEntrySchema = z
  .object({
    at: At,
    action: z.enum(['created', 'edited', 'deleted', 'company_moved', 'paid']),
    /** Who made it; null for the system (a recurring entry, a reminder) or a removed user. */
    user_name: z.string().nullable(),
    reason: z.string().nullable(),
    changes: z.array(
      z.object({
        field: z.string(),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: 'FinanceHistoryEntry' });

// ---- Categories and suppliers (EXP-2, EXP-3) -------------------------------------------------

/**
 * EXP-2: seed categories plus every name typed so far. `system` marks Payroll and Intercompany:
 * they cannot be chosen for an expense or an import, and are used by payroll and intercompany.
 */
export const ExpenseCategorySchema = z
  .object({ id: z.uuid(), name: z.string(), system: z.boolean() })
  .meta({ id: 'ExpenseCategory' });

export const listExpenseCategories = defineRoute({
  id: 'listExpenseCategories',
  method: 'GET',
  path: '/finance/categories',
  summary: 'Expense categories',
  responses: {
    200: z.object({ items: z.array(ExpenseCategorySchema) }).meta({ id: 'ExpenseCategoryList' }),
  },
  ...financeShared,
});

export const SupplierSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    vat_number: z.string().nullable(),
    /** EXP-3: whether bank details are held; the details themselves are admin-only. */
    has_bank_details: z.boolean(),
    created_at: At,
  })
  .meta({ id: 'Supplier' });

const VatNumber = z.string().trim().min(2).max(20);

export const listSuppliers = defineRoute({
  id: 'listSuppliers',
  method: 'GET',
  path: '/finance/suppliers',
  summary: 'List suppliers',
  query: pageQuery.extend({
    /** How the name starts, any case. */
    q: z.string().trim().min(1).max(100).optional(),
  }),
  responses: { 200: pagedOf(SupplierSchema) },
  ...financeShared,
});

export const createSupplier = defineRoute({
  id: 'createSupplier',
  method: 'POST',
  path: '/finance/suppliers',
  summary: 'Add a supplier',
  body: z
    .object({ name: Name, vat_number: VatNumber.nullable().optional() })
    .strict()
    .meta({ id: 'SupplierCreate' }),
  responses: { 201: SupplierSchema },
  ...financeShared,
});

export const updateSupplier = defineRoute({
  id: 'updateSupplier',
  method: 'PATCH',
  path: '/finance/suppliers/:supplierId',
  summary: 'Edit a supplier',
  params: SupplierParams,
  body: z
    .object({ name: Name.optional(), vat_number: VatNumber.nullable().optional() })
    .strict()
    .meta({ id: 'SupplierUpdate' }),
  responses: { 200: SupplierSchema },
  ...financeShared,
});

/** EXP-3: UK bank details. Digits only; the form strips spaces and dashes. */
export const SupplierBankDetailsSchema = z
  .object({
    account_name: z.string().trim().min(1).max(140),
    sort_code: z.string().regex(/^\d{6}$/, 'six digits'),
    account_number: z.string().regex(/^\d{8}$/, 'eight digits'),
    iban: z
      .string()
      .regex(/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/, 'an IBAN without spaces')
      .nullable()
      .optional(),
  })
  .strict()
  .meta({ id: 'SupplierBankDetails' });

const BankDetailsBody = z
  .object({ bank_details: SupplierBankDetailsSchema.nullable() })
  .meta({ id: 'SupplierBankDetailsBody' });

/** EXP-3: admins only; never in a list, an export or a log. */
export const getSupplierBankDetails = defineRoute({
  id: 'getSupplierBankDetails',
  method: 'GET',
  path: '/finance/suppliers/:supplierId/bank-details',
  summary: "A supplier's bank details (admins only)",
  params: SupplierParams,
  responses: { 200: BankDetailsBody },
  ...financeAdmin,
});

/** EXP-3: sets or (with null) clears the bank details. Admins only. */
export const setSupplierBankDetails = defineRoute({
  id: 'setSupplierBankDetails',
  method: 'PUT',
  path: '/finance/suppliers/:supplierId/bank-details',
  summary: "Set a supplier's bank details (admins only)",
  params: SupplierParams,
  body: z.object({ bank_details: SupplierBankDetailsSchema.nullable() }).strict(),
  responses: { 200: SupplierSchema },
  ...financeAdmin,
});

// ---- Expenses (EXP-1, EXP-4, EXP-5, EXP-7) ---------------------------------------------------

export const AttachmentStateSchema = z
  .enum(['scanning', 'clean', 'infected', 'scan_failed'])
  .meta({ id: 'AttachmentState' });

/** EXP-6: a file is readable only once the virus scan marks it clean. */
export const ExpenseAttachmentSchema = z
  .object({
    id: z.uuid(),
    filename: z.string(),
    content_type: z.enum(['application/pdf', 'image/jpeg', 'image/png']),
    size_bytes: z.number().int().min(1),
    state: AttachmentStateSchema,
    uploaded_at: At,
  })
  .meta({ id: 'ExpenseAttachment' });

export const ExpenseSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    supplier: NamedRefSchema,
    category: NamedRefSchema,
    invoice_date: Day,
    due_date: Day.nullable(),
    ...moneyFields,
    invoice_number: z.string().nullable(),
    supplier_vat_number: z.string().nullable(),
    status: ExpenseStatusSchema,
    paid_date: Day.nullable(),
    notes: z.string().nullable(),
    carrier_invoice: CarrierInvoice,
    ad_invoice: AdInvoice,
    attachment_count: z.number().int().min(0),
    /** The recurring template that created it (REC-2), if any. */
    recurring_id: z.uuid().nullable(),
    /** Unpaid and past its due date (London). */
    overdue: z.boolean(),
    created_at: At,
    updated_at: At,
  })
  .meta({ id: 'Expense' });

export const ExpenseDetailSchema = ExpenseSchema.extend({
  attachments: z.array(ExpenseAttachmentSchema),
  history: z.array(FinanceHistoryEntrySchema),
}).meta({ id: 'ExpenseDetail' });

const ExpenseTotalsSchema = z
  .object({ net_pence: PenceTotal, vat_pence: PenceTotal, gross_pence: PenceTotal })
  .meta({ id: 'ExpenseTotals' });

/** Dates are London calendar days, inclusive, on the invoice date. */
export const listExpenses = defineRoute({
  id: 'listExpenses',
  method: 'GET',
  path: '/finance/expenses',
  summary: 'List expenses across permitted companies',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    status: ExpenseStatusSchema.optional(),
    supplier_id: z.uuid().optional(),
    category_id: z.uuid().optional(),
    from: Day.optional(),
    to: Day.optional(),
    overdue: Bool.optional(),
    /** How the supplier name or invoice number starts, any case. */
    q: z.string().trim().min(1).max(100).optional(),
  }),
  responses: {
    /** FIN-2: the totals of every matching row, not just this page. */
    200: pagedOf(ExpenseSchema).extend({ totals: ExpenseTotalsSchema }),
  },
  ...financeTab,
});

export const getExpense = defineRoute({
  id: 'getExpense',
  method: 'GET',
  path: '/finance/expenses/:expenseId',
  summary: 'One expense with its attachments and history',
  params: ExpenseParams,
  responses: { 200: ExpenseDetailSchema },
  ...financeTab,
});

const expenseFields = {
  supplier: NamedRefInputSchema,
  category: NamedRefInputSchema,
  invoice_date: Day,
  due_date: Day.nullable().optional(),
  money: ExpenseMoneyInputSchema,
  invoice_number: OptionalText(100),
  supplier_vat_number: VatNumber.nullable().optional(),
  notes: OptionalText(2_000),
  /** Left out: false for a new expense, unchanged for an edited one. */
  carrier_invoice: CarrierInvoice.optional(),
  ad_invoice: AdInvoice.optional(),
};

export const createExpense = defineRoute({
  id: 'createExpense',
  method: 'POST',
  path: '/finance/expenses',
  summary: 'Record an expense',
  body: z
    .object({
      /** EXP-4: the purchasing company when left out. */
      company_id: z.uuid().optional(),
      /** EXP-4: required when the company is not the purchasing company. */
      reason: Reason.optional(),
      ...expenseFields,
      status: ExpenseStatusSchema.default('unpaid'),
      paid_date: Day.nullable().optional(),
    })
    .strict()
    .refine(oneMark, ONE_MARK)
    .meta({ id: 'ExpenseCreate' }),
  responses: { 201: ExpenseSchema },
  ...financeTab,
});

/**
 * The company never changes here: moving an expense is `moveExpenseCompany` (EXP-4). In a filed VAT
 * period only `status`, `paid_date` and `notes` may change; any other change is 409 `period_filed`
 * (VQ-3). Fields sent with the value they have are no change.
 */
export const updateExpense = defineRoute({
  id: 'updateExpense',
  method: 'PATCH',
  path: '/finance/expenses/:expenseId',
  summary: 'Edit an expense',
  params: ExpenseParams,
  body: z
    .object({
      supplier: expenseFields.supplier.optional(),
      category: expenseFields.category.optional(),
      invoice_date: Day.optional(),
      due_date: expenseFields.due_date,
      money: ExpenseMoneyInputSchema.optional(),
      invoice_number: expenseFields.invoice_number,
      supplier_vat_number: expenseFields.supplier_vat_number,
      notes: expenseFields.notes,
      carrier_invoice: expenseFields.carrier_invoice,
      ad_invoice: expenseFields.ad_invoice,
      status: ExpenseStatusSchema.optional(),
      paid_date: Day.nullable().optional(),
    })
    .strict()
    .refine(oneMark, ONE_MARK)
    .meta({ id: 'ExpenseUpdate' }),
  responses: { 200: ExpenseSchema },
  ...financeTab,
});

/** EXP-4: after a confirmation step, with a typed reason kept in the history. */
export const moveExpenseCompany = defineRoute({
  id: 'moveExpenseCompany',
  method: 'POST',
  path: '/finance/expenses/:expenseId/move',
  summary: 'Move an expense to another company',
  params: ExpenseParams,
  body: z.object({ company_id: z.uuid(), reason: Reason }).strict().meta({ id: 'ExpenseMove' }),
  responses: { 200: ExpenseSchema },
  ...financeTab,
});

export const markExpensePaid = defineRoute({
  id: 'markExpensePaid',
  method: 'POST',
  path: '/finance/expenses/:expenseId/paid',
  summary: 'Mark an expense paid',
  params: ExpenseParams,
  body: z.object({ paid_date: Day }).strict(),
  responses: { 200: ExpenseSchema },
  ...financeTab,
});

export const deleteExpense = defineRoute({
  id: 'deleteExpense',
  method: 'DELETE',
  path: '/finance/expenses/:expenseId',
  summary: 'Delete an expense and its attachments',
  params: ExpenseParams,
  responses: { 204: NoBody },
  ...financeTab,
});

// ---- Attachments (EXP-6) ---------------------------------------------------------------------

/**
 * EXP-6: the file as base64. Its type is read from its content, never from the name; it is
 * scanned before anyone can read it and deleted 6 years after the invoice date. A filed VAT period
 * takes another file, but gives none back: `deleteExpenseAttachment` is then 409 `period_filed`.
 */
export const uploadExpenseAttachment = defineRoute({
  id: 'uploadExpenseAttachment',
  method: 'POST',
  path: '/finance/expenses/:expenseId/attachments',
  summary: 'Attach an invoice file (PDF, JPG or PNG, up to 10 MB)',
  params: ExpenseParams,
  body: z
    .object({
      filename: z.string().trim().min(1).max(200),
      content_base64: z.base64().min(4).max(ATTACHMENT_MAX_BASE64),
    })
    .strict()
    .meta({ id: 'ExpenseAttachmentUpload' }),
  bodyLimitBytes: ATTACHMENT_BODY_LIMIT,
  responses: { 201: ExpenseAttachmentSchema },
  ...financeTab,
});

/** NFR-5: a 5-minute signed link, only for a clean file. */
export const getExpenseAttachmentLink = defineRoute({
  id: 'getExpenseAttachmentLink',
  method: 'GET',
  path: '/finance/expenses/:expenseId/attachments/:attachmentId/link',
  summary: 'A download link for an attachment',
  params: AttachmentParams,
  responses: {
    200: z.object({ url: z.string(), expires_at: At }).meta({ id: 'FileLink' }),
  },
  ...financeTab,
});

export const deleteExpenseAttachment = defineRoute({
  id: 'deleteExpenseAttachment',
  method: 'DELETE',
  path: '/finance/expenses/:expenseId/attachments/:attachmentId',
  summary: 'Remove an attachment',
  params: AttachmentParams,
  responses: { 204: NoBody },
  ...financeTab,
});

// ---- Supplier invoice import (IMP-1 to IMP-4) ------------------------------------------------

/** The longest text an import allows, as JSON: up to 3 bytes a character in other scripts. */
const IMPORT_BODY_LIMIT = 4 * 1024 * 1024;

const ImportBody = z
  .object({
    text: z.string().min(1).max(1_000_000),
    /** (a) a CSV upload or a pasted CSV; (b) a table pasted from a spreadsheet. */
    format: z.enum(['csv', 'tsv']),
    /** Lines (1-based, the header is line 1) removed from the import in the preview. */
    drop_lines: z.array(z.number().int().min(2)).max(IMPORT_MAX_ROWS).default([]),
  })
  .strict()
  .meta({ id: 'ExpenseImportInput' });

const ImportIssue = z
  .object({ code: z.string(), column: z.string().nullable() })
  .meta({ id: 'ExpenseImportIssue' });

/** One parsed row: values as understood, in pence and basis points, null where unreadable. */
export const ExpenseImportRowSchema = z
  .object({
    line: z.number().int().min(2),
    /** False when the line is in `drop_lines`. */
    kept: z.boolean(),
    company: z.string(),
    /** Null when the company is unknown or not one the user may see. */
    company_id: z.uuid().nullable(),
    supplier: z.string(),
    supplier_vat_number: z.string().nullable(),
    invoice_number: z.string().nullable(),
    invoice_date: Day.nullable(),
    due_date: Day.nullable(),
    category: z.string(),
    description: z.string().nullable(),
    basis: VatBasisSchema.nullable(),
    vat_rate_bp: BasisPoints.nullable(),
    net_pence: Pence.nullable(),
    vat_pence: Pence.nullable(),
    gross_pence: Pence.nullable(),
    status: ExpenseStatusSchema.nullable(),
    paid_date: Day.nullable(),
    /**
     * A row with errors cannot be saved until it is fixed or dropped (IMP-3). `period_filed` on
     * `invoice_date`: that day is in a VAT period the company has filed (VQ-3).
     */
    errors: z.array(ImportIssue),
    /** A possible duplicate (same supplier, date and amount): saved if kept. */
    warnings: z.array(ImportIssue),
  })
  .meta({ id: 'ExpenseImportRow' });

export const ExpenseImportPreviewSchema = z
  .object({
    /** Problems with the header itself: a missing or unknown column. */
    header_errors: z.array(ImportIssue),
    rows: z.array(ExpenseImportRowSchema),
    kept_rows: z.number().int().min(0),
    error_rows: z.number().int().min(0),
    /** Every kept row is valid and at least one is kept. */
    can_commit: z.boolean(),
    /** EXP-4: a kept row books to a company other than the purchasing one: the save needs a reason. */
    needs_reason: z.boolean(),
  })
  .meta({ id: 'ExpenseImportPreview' });

/** IMP-3: the preview grid with its checks. Nothing is saved. */
export const previewExpenseImport = defineRoute({
  id: 'previewExpenseImport',
  method: 'POST',
  path: '/finance/imports/preview',
  summary: 'Check an expense import',
  body: ImportBody,
  bodyLimitBytes: IMPORT_BODY_LIMIT,
  responses: { 200: ExpenseImportPreviewSchema },
  ...financeTab,
});

/**
 * IMP-3: checks the same text again and saves every kept row in one go, or nothing (422
 * `import_has_errors`). New suppliers and categories are added as typed. When the preview says
 * `needs_reason`, a typed `reason` is required (422 `reason_required`) and kept in the history of
 * those rows (EXP-4).
 */
export const commitExpenseImport = defineRoute({
  id: 'commitExpenseImport',
  method: 'POST',
  path: '/finance/imports/commit',
  summary: 'Save an expense import',
  body: ImportBody.extend({ reason: Reason.optional() }).meta({ id: 'ExpenseImportCommit' }),
  bodyLimitBytes: IMPORT_BODY_LIMIT,
  responses: {
    201: z
      .object({
        created: z.number().int().min(1),
        expense_ids: z.array(z.uuid()),
      })
      .meta({ id: 'ExpenseImportResult' }),
  },
  ...financeTab,
});

/** IMP-2: the empty template as a CSV file. */
export const getExpenseImportTemplate = defineRoute({
  id: 'getExpenseImportTemplate',
  method: 'GET',
  path: '/finance/imports/template',
  summary: 'The expense import template (CSV)',
  responses: { 200: FileDownloadSchema },
  ...financeShared,
});

// ---- Recurring expenses (REC-1 to REC-3) -----------------------------------------------------

export const RecurringFrequencySchema = z
  .enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly'])
  .meta({ id: 'RecurringFrequency' });

export const RecurringStateSchema = z
  .enum(['active', 'paused', 'ended'])
  .meta({ id: 'RecurringState' });

export const RecurringExpenseSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    supplier: NamedRefSchema,
    category: NamedRefSchema,
    ...moneyFields,
    invoice_number: z.string().nullable(),
    supplier_vat_number: z.string().nullable(),
    notes: z.string().nullable(),
    /** Every entry it makes gets the same mark. */
    carrier_invoice: CarrierInvoice,
    ad_invoice: AdInvoice,
    frequency: RecurringFrequencySchema,
    start_date: Day,
    end_date: Day.nullable(),
    /** Each entry's due date is this many days after its date; null for none. */
    due_after_days: z.number().int().min(0).max(365).nullable(),
    /** REC-1: direct debits are entered as paid on their date. */
    auto_paid: z.boolean(),
    state: RecurringStateSchema,
    /** The next date an entry will be created; null once ended. */
    next_date: Day.nullable(),
    created_at: At,
    updated_at: At,
  })
  .meta({ id: 'RecurringExpense' });

export const listRecurringExpenses = defineRoute({
  id: 'listRecurringExpenses',
  method: 'GET',
  path: '/finance/recurring',
  summary: 'List recurring expense templates',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    state: RecurringStateSchema.optional(),
  }),
  responses: { 200: pagedOf(RecurringExpenseSchema) },
  ...financeTab,
});

const recurringFields = {
  supplier: NamedRefInputSchema,
  category: NamedRefInputSchema,
  money: ExpenseMoneyInputSchema,
  invoice_number: OptionalText(100),
  supplier_vat_number: VatNumber.nullable().optional(),
  notes: OptionalText(2_000),
  carrier_invoice: CarrierInvoice.optional(),
  ad_invoice: AdInvoice.optional(),
  frequency: RecurringFrequencySchema,
  end_date: Day.nullable().optional(),
  due_after_days: z.number().int().min(0).max(365).nullable().optional(),
};

export const createRecurringExpense = defineRoute({
  id: 'createRecurringExpense',
  method: 'POST',
  path: '/finance/recurring',
  summary: 'Add a recurring expense',
  body: z
    .object({
      company_id: z.uuid().optional(),
      reason: Reason.optional(),
      ...recurringFields,
      start_date: Day,
      auto_paid: z.boolean().default(false),
    })
    .strict()
    .refine(oneMark, ONE_MARK)
    .meta({ id: 'RecurringExpenseCreate' }),
  responses: { 201: RecurringExpenseSchema },
  ...financeTab,
});

/** REC-3: changes future entries only; entries already made stay as they are. */
export const updateRecurringExpense = defineRoute({
  id: 'updateRecurringExpense',
  method: 'PATCH',
  path: '/finance/recurring/:recurringId',
  summary: 'Edit a recurring expense (future entries only)',
  params: RecurringParams,
  body: z
    .object({
      supplier: recurringFields.supplier.optional(),
      category: recurringFields.category.optional(),
      money: ExpenseMoneyInputSchema.optional(),
      invoice_number: recurringFields.invoice_number,
      supplier_vat_number: recurringFields.supplier_vat_number,
      notes: recurringFields.notes,
      carrier_invoice: recurringFields.carrier_invoice,
      ad_invoice: recurringFields.ad_invoice,
      frequency: RecurringFrequencySchema.optional(),
      end_date: recurringFields.end_date,
      due_after_days: recurringFields.due_after_days,
      auto_paid: z.boolean().optional(),
    })
    .strict()
    .refine(oneMark, ONE_MARK)
    .meta({ id: 'RecurringExpenseUpdate' }),
  responses: { 200: RecurringExpenseSchema },
  ...financeTab,
});

/** REC-3: no entries are made while paused. */
export const pauseRecurringExpense = defineRoute({
  id: 'pauseRecurringExpense',
  method: 'POST',
  path: '/finance/recurring/:recurringId/pause',
  summary: 'Pause a recurring expense',
  params: RecurringParams,
  responses: { 200: RecurringExpenseSchema },
  ...financeTab,
});

/** Starts again from the next date on or after today; missed dates are not filled in. */
export const resumeRecurringExpense = defineRoute({
  id: 'resumeRecurringExpense',
  method: 'POST',
  path: '/finance/recurring/:recurringId/resume',
  summary: 'Resume a recurring expense',
  params: RecurringParams,
  responses: { 200: RecurringExpenseSchema },
  ...financeTab,
});

/** REC-3: ends it for good. */
export const endRecurringExpense = defineRoute({
  id: 'endRecurringExpense',
  method: 'POST',
  path: '/finance/recurring/:recurringId/end',
  summary: 'End a recurring expense',
  params: RecurringParams,
  responses: { 200: RecurringExpenseSchema },
  ...financeTab,
});

// ---- Employees and payroll (PAY-1 to PAY-6, USR-10) ------------------------------------------

/** PAY-1: Remote/Onsite is a label only. */
export const WorkModeSchema = z.enum(['remote', 'onsite']).meta({ id: 'WorkMode' });

/**
 * PAY-1. PAY-3: never a National Insurance number, bank details, home address, date of birth or
 * phone. USR-10: an employee is never a user and has no login.
 */
export const EmployeeSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    name: z.string(),
    reference: z.string(),
    role: z.string(),
    work_mode: WorkModeSchema,
    start_date: Day,
    end_date: Day.nullable(),
    active: z.boolean(),
    created_at: At,
    updated_at: At,
  })
  .meta({ id: 'Employee' });

export const listEmployees = defineRoute({
  id: 'listEmployees',
  method: 'GET',
  path: '/finance/employees',
  summary: 'List employees',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    active: Bool.optional(),
    /** How the name or reference starts, any case. */
    q: z.string().trim().min(1).max(100).optional(),
  }),
  responses: { 200: pagedOf(EmployeeSchema) },
  ...financeTab,
});

const employeeFields = {
  name: Name,
  reference: z.string().trim().min(1).max(50),
  role: z.string().trim().min(1).max(100),
  work_mode: WorkModeSchema,
  start_date: Day,
  end_date: Day.nullable().optional(),
};

export const EmployeeCreateSchema = z
  .object({
    /** PAY-1: the purchasing company when left out. */
    company_id: z.uuid().optional(),
    ...employeeFields,
    active: z.boolean().default(true),
  })
  .strict()
  .meta({ id: 'EmployeeCreate' });

export const EmployeeUpdateSchema = z
  .object({
    company_id: z.uuid().optional(),
    name: employeeFields.name.optional(),
    reference: employeeFields.reference.optional(),
    role: employeeFields.role.optional(),
    work_mode: WorkModeSchema.optional(),
    start_date: Day.optional(),
    end_date: employeeFields.end_date,
    active: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'EmployeeUpdate' });

export const createEmployee = defineRoute({
  id: 'createEmployee',
  method: 'POST',
  path: '/finance/employees',
  summary: 'Add an employee record',
  body: EmployeeCreateSchema,
  responses: { 201: EmployeeSchema },
  ...financeTab,
});

export const updateEmployee = defineRoute({
  id: 'updateEmployee',
  method: 'PATCH',
  path: '/finance/employees/:employeeId',
  summary: 'Edit an employee record',
  params: EmployeeParams,
  body: EmployeeUpdateSchema,
  responses: { 200: EmployeeSchema },
  ...financeTab,
});

/** PAY-2: one record per employee per month; it belongs to the employee's company (PAY-4). */
export const PayrollRecordSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    employee: z.object({ id: z.uuid(), name: z.string(), reference: z.string() }),
    month: Month,
    payment_date: Day,
    total_cost_pence: Pence,
    net_paid_pence: Pence,
    provider_reference: z.string().nullable(),
    created_at: At,
    updated_at: At,
  })
  .meta({ id: 'PayrollRecord' });

export const listPayroll = defineRoute({
  id: 'listPayroll',
  method: 'GET',
  path: '/finance/payroll',
  summary: 'List payroll records',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    employee_id: z.uuid().optional(),
    from_month: Month.optional(),
    to_month: Month.optional(),
  }),
  responses: {
    200: pagedOf(PayrollRecordSchema).extend({
      totals: z
        .object({ total_cost_pence: PenceTotal, net_paid_pence: PenceTotal })
        .meta({ id: 'PayrollTotals' }),
    }),
  },
  ...financeTab,
});

const payrollFields = {
  month: Month,
  payment_date: Day,
  total_cost_pence: Pence,
  /** Never more than the total cost. */
  net_paid_pence: Pence,
  provider_reference: OptionalText(100),
};

export const createPayrollRecord = defineRoute({
  id: 'createPayrollRecord',
  method: 'POST',
  path: '/finance/payroll',
  summary: 'Add a monthly payroll record',
  body: z
    .object({ employee_id: z.uuid(), ...payrollFields })
    .strict()
    .meta({ id: 'PayrollRecordCreate' }),
  responses: { 201: PayrollRecordSchema },
  ...financeTab,
});

export const updatePayrollRecord = defineRoute({
  id: 'updatePayrollRecord',
  method: 'PATCH',
  path: '/finance/payroll/:payrollId',
  summary: 'Edit a payroll record',
  params: PayrollParams,
  body: z
    .object({
      month: Month.optional(),
      payment_date: Day.optional(),
      total_cost_pence: Pence.optional(),
      net_paid_pence: Pence.optional(),
      provider_reference: payrollFields.provider_reference,
    })
    .strict()
    .meta({ id: 'PayrollRecordUpdate' }),
  responses: { 200: PayrollRecordSchema },
  ...financeTab,
});

export const deletePayrollRecord = defineRoute({
  id: 'deletePayrollRecord',
  method: 'DELETE',
  path: '/finance/payroll/:payrollId',
  summary: 'Delete a payroll record',
  params: PayrollParams,
  responses: { 204: NoBody },
  ...financeTab,
});

export const financeRoutes = [
  listExpenseCategories,
  listSuppliers,
  createSupplier,
  updateSupplier,
  getSupplierBankDetails,
  setSupplierBankDetails,
  listExpenses,
  getExpense,
  createExpense,
  updateExpense,
  moveExpenseCompany,
  markExpensePaid,
  deleteExpense,
  uploadExpenseAttachment,
  getExpenseAttachmentLink,
  deleteExpenseAttachment,
  previewExpenseImport,
  commitExpenseImport,
  getExpenseImportTemplate,
  listRecurringExpenses,
  createRecurringExpense,
  updateRecurringExpense,
  pauseRecurringExpense,
  resumeRecurringExpense,
  endRecurringExpense,
  listEmployees,
  createEmployee,
  updateEmployee,
  listPayroll,
  createPayrollRecord,
  updatePayrollRecord,
  deletePayrollRecord,
] as const;
