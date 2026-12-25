import { Readable } from 'node:stream';
import type { financeRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import {
  ApiError,
  EXPENSE_IMPORT_COLUMNS,
  londonDate,
  pence,
  toCsv,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import {
  FinanceRefused,
  pgCode,
  type AttachmentRow,
  type BankDetails,
  type EmployeeRow,
  type ExpenseDetail,
  type ExpenseImporter,
  type ExpenseImportPreview,
  type ExpensePatch,
  type ExpenseRow,
  type FinanceActor,
  type FinanceRefusal,
  type FinanceRepository,
  type MoneyInput,
  type PayrollRepository,
  type PayrollRow,
  type RecurringRepository,
  type RecurringRow,
  type SupplierRow,
} from '@omnibridge/db';
import { acceptUpload, sniffType, UploadRejected, type FileStore } from '@omnibridge/files';
import { financeDailyJob, type JobQueue } from '@omnibridge/queue';
import type { Handlers } from './contract.ts';

/*
 * M16 Finance I (T-1601, ADR-102). Each request is one transaction: the change, its audit event
 * and the scan job of an upload belong together. Company scope is row-level security: a company the
 * user may not see, and anything in it, is simply not there (404).
 */

export interface FinanceOptions {
  repo: FinanceRepository;
  recurring: RecurringRepository;
  payroll: PayrollRepository;
  importer: ExpenseImporter;
  files: FileStore;
  /** Queues the virus scan of an upload (SEC-2) and the entry of a template due today (REC-2). */
  queue: Pick<JobQueue, 'send'>;
  /** Clears a bill's reminder once it is paid, deleted or due on another day (NTF-1). */
  notifier: Pick<Notifier, 'resolve'>;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** A refusal that names the field to change, as a form error. */
const FIELD_ERRORS: Partial<Record<FinanceRefusal, { path: string; message: string }>> = {
  no_purchasing_company: { path: 'company_id', message: 'Choose the company.' },
  system_category: {
    path: 'category',
    message: 'Payroll and Intercompany are kept by OmniBridge. Choose another category.',
  },
  invoice_too_old: {
    path: 'invoice_date',
    message: 'Enter a date in the last 6 years. Older expenses are not kept.',
  },
  month_too_old: {
    path: 'month',
    message: 'Enter a month in the last 6 years. Older payroll is not kept.',
  },
  leaver_too_old: {
    path: 'end_date',
    message: 'Enter a date in the last 6 years. Older employee records are not kept.',
  },
  paid_date_required: { path: 'paid_date', message: 'Enter the date it was paid.' },
  paid_date_unpaid: { path: 'paid_date', message: 'An unpaid expense has no paid date.' },
  vat_above_gross: { path: 'money.vat_pence', message: 'The VAT is more than the total.' },
  amount_too_large: { path: 'money.amount_pence', message: 'The amount is too large.' },
  end_before_start: { path: 'end_date', message: 'The end date is before the start date.' },
  no_entry_before_end: {
    path: 'end_date',
    message: 'No entry would be made: the next one is after the end date.',
  },
  net_above_total: {
    path: 'net_paid_pence',
    message: 'The net pay is more than the total cost.',
  },
};

/** A refusal because of what is already saved. */
const CONFLICTS: Partial<Record<FinanceRefusal, string>> = {
  same_company: 'The expense is already booked to that company.',
  duplicate_name: 'A supplier with that name already exists.',
  recurring_ended: 'This recurring expense has ended. Add a new one instead.',
  duplicate_reference: 'That company already has an employee with this reference.',
  duplicate_month: 'This employee already has a payroll record for that month.',
  not_a_draft: 'This transfer is no longer a suggestion. Load it again.',
  period_not_over: 'Only a whole VAT period that is over can be filed.',
  period_already_filed: 'This VAT period is filed already.',
  period_not_filed: 'This VAT period is not filed.',
  cluster_name_taken: 'A cluster with that name already exists.',
  in_another_cluster: 'One of these channel accounts is in another cluster already.',
  xero_off: 'Xero journals are off in the finance settings.',
  not_posted: 'This transfer was deleted or dismissed, so it cannot change.',
  employee_has_payroll:
    'This employee has payroll records, which stay with the company that paid them. End them ' +
    'here and add them to the other company.',
};

function periodFiled(): never {
  throw new ApiError({
    status: 409,
    code: 'period_filed',
    detail:
      'That day is in a VAT period that was filed. A bill in it can still be marked paid or unpaid, ' +
      'get notes and get another file. For anything else, an admin can unlock the period.',
  });
}

export function refused(err: unknown): never {
  // VQ-3: the database's own no, which holds for every write.
  if (pgCode(err) === 'OBF01') return periodFiled();
  if (!(err instanceof FinanceRefused)) throw err;
  const field = FIELD_ERRORS[err.code];
  if (field !== undefined) {
    throw new ApiError({
      status: 400,
      code: 'validation_failed',
      detail: field.message,
      errors: [{ location: 'body', ...field }],
    });
  }
  const conflict = CONFLICTS[err.code];
  if (conflict !== undefined) {
    throw new ApiError({ status: 409, code: 'conflict', detail: conflict });
  }
  if (err.code === 'period_filed') return periodFiled();
  if (err.code === 'figures_changed') {
    throw new ApiError({
      status: 409,
      code: 'figures_changed',
      detail: 'The figures changed since you looked. Check the new ones first.',
    });
  }
  if (err.code === 'version_conflict') {
    throw new ApiError({
      status: 409,
      code: 'version_conflict',
      detail: 'Somebody else changed this first. Load it again.',
    });
  }
  if (err.code === 'reason_required') {
    throw new ApiError({
      status: 422,
      code: 'reason_required',
      detail: 'Say why this is booked to a company other than the purchasing company.',
    });
  }
  if (err.code === 'import_has_errors') {
    throw new ApiError({
      status: 422,
      code: 'import_has_errors',
      detail: 'Nothing was saved. Fix or drop the rows with errors first.',
    });
  }
  throw new ApiError({ status: 404, code: 'not_found' });
}

/** EXP-6: what the upload checks say, in the API's words. */
function uploadRefused(err: unknown): never {
  if (!(err instanceof UploadRejected)) throw err;
  if (err.code === 'too_large') {
    throw new ApiError({
      status: 413,
      code: 'payload_too_large',
      detail: 'A file can be at most 10 MB.',
    });
  }
  throw new ApiError({
    status: 415,
    code: 'unsupported_media_type',
    detail: 'Only PDF, JPG and PNG files are accepted, and the name must match the content.',
  });
}

function supplier(s: SupplierRow) {
  return {
    id: s.id,
    name: s.name,
    vat_number: s.vatNumber,
    has_bank_details: s.hasBankDetails,
    created_at: s.createdAt.toISOString(),
  };
}

function bankDetails(d: BankDetails) {
  return {
    account_name: d.accountName,
    sort_code: d.sortCode,
    account_number: d.accountNumber,
    iban: d.iban,
  };
}

function expense(e: ExpenseRow) {
  return {
    id: e.id,
    company_id: e.companyId,
    supplier: e.supplier,
    category: e.category,
    invoice_date: e.invoiceDate,
    due_date: e.dueDate,
    basis: e.basis,
    net_pence: Number(e.net),
    vat_pence: Number(e.vat),
    gross_pence: Number(e.gross),
    vat_rate_bp: e.vatRateBp,
    vat_edited: e.vatEdited,
    invoice_number: e.invoiceNumber,
    supplier_vat_number: e.supplierVatNumber,
    status: e.status,
    paid_date: e.paidDate,
    notes: e.notes,
    carrier_invoice: e.carrierInvoice,
    ad_invoice: e.adInvoice,
    attachment_count: e.attachmentCount,
    recurring_id: e.recurringId,
    overdue: e.overdue,
    created_at: e.createdAt.toISOString(),
    updated_at: e.updatedAt.toISOString(),
  };
}

function recurringExpense(r: RecurringRow) {
  return {
    id: r.id,
    company_id: r.companyId,
    supplier: r.supplier,
    category: r.category,
    basis: r.basis,
    net_pence: Number(r.net),
    vat_pence: Number(r.vat),
    gross_pence: Number(r.gross),
    vat_rate_bp: r.vatRateBp,
    vat_edited: r.vatEdited,
    invoice_number: r.invoiceNumber,
    supplier_vat_number: r.supplierVatNumber,
    notes: r.notes,
    carrier_invoice: r.carrierInvoice,
    ad_invoice: r.adInvoice,
    frequency: r.frequency,
    start_date: r.startDate,
    end_date: r.endDate,
    due_after_days: r.dueAfterDays,
    auto_paid: r.autoPaid,
    state: r.state,
    next_date: r.nextDate,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  };
}

function employee(e: EmployeeRow) {
  return {
    id: e.id,
    company_id: e.companyId,
    name: e.name,
    reference: e.reference,
    role: e.role,
    work_mode: e.workMode,
    start_date: e.startDate,
    end_date: e.endDate,
    active: e.active,
    created_at: e.createdAt.toISOString(),
    updated_at: e.updatedAt.toISOString(),
  };
}

function payrollRecord(p: PayrollRow) {
  return {
    id: p.id,
    company_id: p.companyId,
    employee: p.employee,
    month: p.month,
    payment_date: p.paymentDate,
    total_cost_pence: Number(p.totalCost),
    net_paid_pence: Number(p.netPaid),
    provider_reference: p.providerReference,
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

const orNull = (value: bigint | null) => (value === null ? null : Number(value));

function importPreview(p: ExpenseImportPreview) {
  return {
    header_errors: p.headerErrors,
    rows: p.rows.map((r) => ({
      line: r.line,
      kept: r.kept,
      company: r.company,
      company_id: r.companyId,
      supplier: r.supplier,
      supplier_vat_number: r.supplierVatNumber,
      invoice_number: r.invoiceNumber,
      invoice_date: r.invoiceDate,
      due_date: r.dueDate,
      category: r.category,
      description: r.description,
      basis: r.basis,
      vat_rate_bp: r.rateBp,
      net_pence: orNull(r.net),
      vat_pence: orNull(r.vat),
      gross_pence: orNull(r.gross),
      status: r.status,
      paid_date: r.paidDate,
      errors: r.errors,
      warnings: r.warnings,
    })),
    kept_rows: p.keptRows,
    error_rows: p.errorRows,
    can_commit: p.canCommit,
    needs_reason: p.needsReason,
  };
}

function attachment(a: AttachmentRow) {
  return {
    id: a.id,
    filename: a.filename,
    content_type: a.contentType,
    size_bytes: a.sizeBytes,
    state: a.state,
    uploaded_at: a.uploadedAt.toISOString(),
  };
}

function detail(e: ExpenseDetail) {
  return {
    ...expense(e),
    attachments: e.attachments.map(attachment),
    history: e.history.map((h) => ({
      at: h.at.toISOString(),
      action: h.action,
      user_name: h.userName,
      reason: h.reason,
      changes: h.changes,
    })),
  };
}

interface MoneyBody {
  basis: 'inclusive' | 'exclusive';
  amount_pence: number;
  vat_rate_bp: number;
  vat_pence?: number | null | undefined;
}

function money(m: MoneyBody): MoneyInput {
  return {
    basis: m.basis,
    amount: pence(BigInt(m.amount_pence)),
    rateBp: m.vat_rate_bp,
    vat: m.vat_pence == null ? null : pence(BigInt(m.vat_pence)),
  };
}

interface ImportBody {
  text: string;
  format: 'csv' | 'tsv';
  drop_lines: number[];
}

const importInput = (b: ImportBody) => ({
  text: b.text,
  format: b.format,
  dropLines: b.drop_lines,
});

/** Leaves out what the request left out, so a patch changes only what it names. */
export function given<T extends object>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

export function financeHandlers(options?: FinanceOptions): Handlers<typeof financeRoutes> {
  /** Without its options every route answers 404. */
  const unbuilt: Handlers<typeof financeRoutes> = {
    listExpenseCategories: notFound,
    listSuppliers: notFound,
    createSupplier: notFound,
    updateSupplier: notFound,
    getSupplierBankDetails: notFound,
    setSupplierBankDetails: notFound,
    listExpenses: notFound,
    getExpense: notFound,
    createExpense: notFound,
    updateExpense: notFound,
    moveExpenseCompany: notFound,
    markExpensePaid: notFound,
    deleteExpense: notFound,
    uploadExpenseAttachment: notFound,
    getExpenseAttachmentLink: notFound,
    deleteExpenseAttachment: notFound,
    previewExpenseImport: notFound,
    commitExpenseImport: notFound,
    getExpenseImportTemplate: notFound,
    listRecurringExpenses: notFound,
    createRecurringExpense: notFound,
    updateRecurringExpense: notFound,
    pauseRecurringExpense: notFound,
    resumeRecurringExpense: notFound,
    endRecurringExpense: notFound,
    listEmployees: notFound,
    createEmployee: notFound,
    updateEmployee: notFound,
    listPayroll: notFound,
    createPayrollRecord: notFound,
    updatePayrollRecord: notFound,
    deletePayrollRecord: notFound,
  };
  if (options === undefined) return unbuilt;
  const { repo, recurring, payroll, importer, files, queue, notifier } = options;

  const by = (session: { userId: string }, request: { ip: string }): FinanceActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });
  /** EXP-5: the reminder goes with its reason: paid, or due on another day or at another company. */
  const clearReminder = (tenant: TenantContext, expenseId: string) =>
    notifier.resolve(tenant, 'finance.bill_due', { kind: 'expense', id: expenseId });
  const changed = async (tenant: TenantContext, e: ExpenseRow) => {
    if (!e.reminded) await clearReminder(tenant, e.id);
    return expense(e);
  };
  const patchExpense = async (
    tenant: TenantContext,
    who: FinanceActor,
    id: string,
    patch: ExpensePatch,
  ) => changed(tenant, await repo.updateExpense(tenant, who, id, patch).catch(refused));
  /** REC-2: an entry due today is made now, not by tomorrow's daily job. */
  const scheduled = async (tenant: TenantContext, r: RecurringRow) => {
    if (r.state === 'active' && r.nextDate !== null && r.nextDate <= londonDate(new Date())) {
      await queue.send(financeDailyJob, {
        ctx: tenant,
        idempotencyKey: `finance.daily:${r.id}:${String(r.updatedAt.getTime())}`,
        payload: {},
      });
    }
    return recurringExpense(r);
  };

  return {
    listExpenseCategories: async ({ tenant }) => ({
      status: 200,
      body: { items: await repo.listCategories(tenant) },
    }),

    listSuppliers: async ({ tenant, query }) => {
      const found = await repo.listSuppliers(
        tenant,
        given({ q: query.q }),
        { offset: pageOffset(query), limit: query.limit },
        TOTAL_COUNT_CAP + 1,
      );
      const body = await pageResult({
        items: found.items.map(supplier),
        page: query.page,
        limit: query.limit,
        countUpTo: () => Promise.resolve(found.total),
      });
      return { status: 200, body };
    },

    createSupplier: async ({ tenant, session, request, body }) => ({
      status: 201,
      body: supplier(
        await repo
          .createSupplier(tenant, by(session, request), {
            name: body.name,
            vatNumber: body.vat_number ?? null,
          })
          .catch(refused),
      ),
    }),

    updateSupplier: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: supplier(
        await repo
          .updateSupplier(
            tenant,
            by(session, request),
            params.supplierId,
            given({ name: body.name, vatNumber: body.vat_number }),
          )
          .catch(refused),
      ),
    }),

    getSupplierBankDetails: async ({ tenant, params }) => {
      const found = await repo.bankDetails(tenant, params.supplierId).catch(refused);
      return { status: 200, body: { bank_details: found === null ? null : bankDetails(found) } };
    },

    setSupplierBankDetails: async ({ tenant, session, request, params, body }) => {
      const d = body.bank_details;
      const details =
        d === null
          ? null
          : {
              accountName: d.account_name,
              sortCode: d.sort_code,
              accountNumber: d.account_number,
              iban: d.iban ?? null,
            };
      const saved = await repo
        .setBankDetails(tenant, by(session, request), params.supplierId, details)
        .catch(refused);
      return { status: 200, body: supplier(saved) };
    },

    listExpenses: async ({ tenant, query }) => {
      const found = await repo
        .listExpenses(
          tenant,
          given({
            companyId: query.company_id,
            status: query.status,
            supplierId: query.supplier_id,
            categoryId: query.category_id,
            from: query.from,
            to: query.to,
            overdue: query.overdue === undefined ? undefined : query.overdue === 'true',
            q: query.q,
          }),
          { offset: pageOffset(query), limit: query.limit },
        )
        .catch(refused);
      const page = await pageResult({
        items: found.items.map(expense),
        page: query.page,
        limit: query.limit,
        countUpTo: () => Promise.resolve(found.total),
      });
      return {
        status: 200,
        body: {
          ...page,
          totals: {
            net_pence: Number(found.totals.net),
            vat_pence: Number(found.totals.vat),
            gross_pence: Number(found.totals.gross),
          },
        },
      };
    },

    getExpense: async ({ tenant, params }) => ({
      status: 200,
      body: detail(await repo.getExpense(tenant, params.expenseId).catch(refused)),
    }),

    createExpense: async ({ tenant, session, request, body }) => {
      const made = await repo
        .createExpense(tenant, by(session, request), {
          ...given({ companyId: body.company_id, reason: body.reason }),
          supplier: body.supplier,
          category: body.category,
          invoiceDate: body.invoice_date,
          dueDate: body.due_date ?? null,
          money: money(body.money),
          invoiceNumber: body.invoice_number ?? null,
          supplierVatNumber: body.supplier_vat_number ?? null,
          notes: body.notes ?? null,
          carrierInvoice: body.carrier_invoice ?? false,
          adInvoice: body.ad_invoice ?? false,
          status: body.status,
          paidDate: body.paid_date ?? null,
        })
        .catch(refused);
      return { status: 201, body: expense(made) };
    },

    updateExpense: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: await patchExpense(
        tenant,
        by(session, request),
        params.expenseId,
        given({
          supplier: body.supplier,
          category: body.category,
          invoiceDate: body.invoice_date,
          dueDate: body.due_date,
          money: body.money === undefined ? undefined : money(body.money),
          invoiceNumber: body.invoice_number,
          supplierVatNumber: body.supplier_vat_number,
          notes: body.notes,
          carrierInvoice: body.carrier_invoice,
          adInvoice: body.ad_invoice,
          status: body.status,
          paidDate: body.paid_date,
        }),
      ),
    }),

    moveExpenseCompany: async ({ tenant, session, request, params, body }) => {
      const moved = await repo
        .moveExpense(tenant, by(session, request), params.expenseId, body.company_id, body.reason)
        .catch(refused);
      return { status: 200, body: await changed(tenant, moved) };
    },

    markExpensePaid: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: await patchExpense(tenant, by(session, request), params.expenseId, {
        status: 'paid',
        paidDate: body.paid_date,
      }),
    }),

    deleteExpense: async ({ tenant, session, request, params }) => {
      await repo.deleteExpense(tenant, by(session, request), params.expenseId).catch(refused);
      await clearReminder(tenant, params.expenseId);
      return { status: 204, body: null };
    },

    uploadExpenseAttachment: async ({ tenant, session, request, params, body }) => {
      // Before anything is written to disk: an expense the user cannot see takes no file.
      await repo.getExpense(tenant, params.expenseId).catch(refused);
      const bytes = Buffer.from(body.content_base64, 'base64');
      const fileId = await acceptUpload({ store: files, queue }, tenant, {
        bytes,
        filename: body.filename,
        // The type is the content's own (EXP-6); the file's extension must agree with it.
        declaredType: sniffType(bytes) ?? 'application/octet-stream',
      }).catch(uploadRefused);
      const added = await repo
        .addAttachment(tenant, by(session, request), params.expenseId, {
          fileId,
          filename: body.filename,
        })
        .catch(async (err: unknown) => {
          // The bytes are on disk, but this request's rows roll back: nothing would purge them.
          await files.delete(tenant, fileId).catch(() => undefined);
          return refused(err);
        });
      return { status: 201, body: attachment(added) };
    },

    getExpenseAttachmentLink: async ({ tenant, session, params }) => {
      const found = await repo
        .getAttachment(tenant, params.expenseId, params.attachmentId)
        .catch(refused);
      // Read through the expense above, so this user may have it (PERM-3).
      const signed = await files.signedUrl(tenant, found.fileId, session.sessionId, () =>
        Promise.resolve(true),
      );
      if (signed === undefined) {
        throw new ApiError({
          status: 409,
          code: 'file_not_ready',
          detail:
            found.state === 'scanning'
              ? 'The file is still being scanned. Try again in a moment.'
              : 'The virus scan refused this file, so it cannot be opened.',
        });
      }
      return {
        status: 200,
        body: { url: signed.url, expires_at: new Date(signed.link.exp * 1_000).toISOString() },
      };
    },

    deleteExpenseAttachment: async ({ tenant, session, request, params }) => {
      await repo
        .deleteAttachment(tenant, by(session, request), params.expenseId, params.attachmentId)
        .catch(refused);
      return { status: 204, body: null };
    },

    previewExpenseImport: async ({ tenant, body }) => ({
      status: 200,
      body: importPreview(await importer.preview(tenant, importInput(body))),
    }),

    commitExpenseImport: async ({ tenant, session, request, body }) => {
      const ids = await importer
        .commit(tenant, by(session, request), {
          ...importInput(body),
          ...given({ reason: body.reason }),
        })
        .catch(refused);
      return { status: 201, body: { created: ids.length, expense_ids: ids } };
    },

    getExpenseImportTemplate: () => {
      const header = Buffer.from(toCsv(EXPENSE_IMPORT_COLUMNS, []), 'utf8');
      return Promise.resolve({
        status: 200,
        body: {
          stream: Readable.from([header]),
          contentType: 'text/csv; charset=utf-8',
          sizeBytes: header.length,
        },
      });
    },

    listRecurringExpenses: async ({ tenant, query }) => {
      const found = await recurring
        .list(tenant, given({ companyId: query.company_id, state: query.state }), {
          offset: pageOffset(query),
          limit: query.limit,
        })
        .catch(refused);
      const body = await pageResult({
        items: found.items.map(recurringExpense),
        page: query.page,
        limit: query.limit,
        countUpTo: () => Promise.resolve(found.total),
      });
      return { status: 200, body };
    },

    createRecurringExpense: async ({ tenant, session, request, body }) => {
      const made = await recurring
        .create(tenant, by(session, request), {
          ...given({ companyId: body.company_id, reason: body.reason }),
          supplier: body.supplier,
          category: body.category,
          money: money(body.money),
          invoiceNumber: body.invoice_number ?? null,
          supplierVatNumber: body.supplier_vat_number ?? null,
          notes: body.notes ?? null,
          carrierInvoice: body.carrier_invoice ?? false,
          adInvoice: body.ad_invoice ?? false,
          frequency: body.frequency,
          startDate: body.start_date,
          endDate: body.end_date ?? null,
          dueAfterDays: body.due_after_days ?? null,
          autoPaid: body.auto_paid,
        })
        .catch(refused);
      return { status: 201, body: await scheduled(tenant, made) };
    },

    updateRecurringExpense: async ({ tenant, session, request, params, body }) => {
      const saved = await recurring
        .update(
          tenant,
          by(session, request),
          params.recurringId,
          given({
            supplier: body.supplier,
            category: body.category,
            money: body.money === undefined ? undefined : money(body.money),
            invoiceNumber: body.invoice_number,
            supplierVatNumber: body.supplier_vat_number,
            notes: body.notes,
            carrierInvoice: body.carrier_invoice,
            adInvoice: body.ad_invoice,
            frequency: body.frequency,
            endDate: body.end_date,
            dueAfterDays: body.due_after_days,
            autoPaid: body.auto_paid,
          }),
        )
        .catch(refused);
      return { status: 200, body: await scheduled(tenant, saved) };
    },

    pauseRecurringExpense: async ({ tenant, session, request, params }) => ({
      status: 200,
      body: recurringExpense(
        await recurring.pause(tenant, by(session, request), params.recurringId).catch(refused),
      ),
    }),

    resumeRecurringExpense: async ({ tenant, session, request, params }) => {
      const resumed = await recurring
        .resume(tenant, by(session, request), params.recurringId)
        .catch(refused);
      return { status: 200, body: await scheduled(tenant, resumed) };
    },

    endRecurringExpense: async ({ tenant, session, request, params }) => ({
      status: 200,
      body: recurringExpense(
        await recurring.end(tenant, by(session, request), params.recurringId).catch(refused),
      ),
    }),

    listEmployees: async ({ tenant, query }) => {
      const found = await payroll
        .listEmployees(
          tenant,
          given({
            companyId: query.company_id,
            active: query.active === undefined ? undefined : query.active === 'true',
            q: query.q,
          }),
          { offset: pageOffset(query), limit: query.limit },
        )
        .catch(refused);
      const body = await pageResult({
        items: found.items.map(employee),
        page: query.page,
        limit: query.limit,
        countUpTo: () => Promise.resolve(found.total),
      });
      return { status: 200, body };
    },

    createEmployee: async ({ tenant, session, request, body }) => {
      const made = await payroll
        .createEmployee(tenant, by(session, request), {
          ...given({ companyId: body.company_id }),
          name: body.name,
          reference: body.reference,
          role: body.role,
          workMode: body.work_mode,
          startDate: body.start_date,
          endDate: body.end_date ?? null,
          active: body.active,
        })
        .catch(refused);
      return { status: 201, body: employee(made) };
    },

    updateEmployee: async ({ tenant, session, request, params, body }) => {
      const saved = await payroll
        .updateEmployee(
          tenant,
          by(session, request),
          params.employeeId,
          given({
            companyId: body.company_id,
            name: body.name,
            reference: body.reference,
            role: body.role,
            workMode: body.work_mode,
            startDate: body.start_date,
            endDate: body.end_date,
            active: body.active,
          }),
        )
        .catch(refused);
      return { status: 200, body: employee(saved) };
    },

    listPayroll: async ({ tenant, query }) => {
      const found = await payroll
        .listPayroll(
          tenant,
          given({
            companyId: query.company_id,
            employeeId: query.employee_id,
            fromMonth: query.from_month,
            toMonth: query.to_month,
          }),
          { offset: pageOffset(query), limit: query.limit },
        )
        .catch(refused);
      const page = await pageResult({
        items: found.items.map(payrollRecord),
        page: query.page,
        limit: query.limit,
        countUpTo: () => Promise.resolve(found.total),
      });
      return {
        status: 200,
        body: {
          ...page,
          totals: {
            total_cost_pence: Number(found.totals.totalCost),
            net_paid_pence: Number(found.totals.netPaid),
          },
        },
      };
    },

    createPayrollRecord: async ({ tenant, session, request, body }) => {
      const made = await payroll
        .createPayroll(tenant, by(session, request), {
          employeeId: body.employee_id,
          month: body.month,
          paymentDate: body.payment_date,
          totalCost: BigInt(body.total_cost_pence),
          netPaid: BigInt(body.net_paid_pence),
          providerReference: body.provider_reference ?? null,
        })
        .catch(refused);
      return { status: 201, body: payrollRecord(made) };
    },

    updatePayrollRecord: async ({ tenant, session, request, params, body }) => {
      const saved = await payroll
        .updatePayroll(
          tenant,
          by(session, request),
          params.payrollId,
          given({
            month: body.month,
            paymentDate: body.payment_date,
            totalCost:
              body.total_cost_pence === undefined ? undefined : BigInt(body.total_cost_pence),
            netPaid: body.net_paid_pence === undefined ? undefined : BigInt(body.net_paid_pence),
            providerReference: body.provider_reference,
          }),
        )
        .catch(refused);
      return { status: 200, body: payrollRecord(saved) };
    },

    deletePayrollRecord: async ({ tenant, session, request, params }) => {
      await payroll.deletePayroll(tenant, by(session, request), params.payrollId).catch(refused);
      return { status: 204, body: null };
    },
  };
}
