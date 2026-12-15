import type { financeRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import { ApiError, pence, type Notifier, type TenantContext } from '@omnibridge/core';
import {
  FinanceRefused,
  type AttachmentRow,
  type BankDetails,
  type ExpenseDetail,
  type ExpenseImporter,
  type ExpensePatch,
  type ExpenseRow,
  type FinanceActor,
  type FinanceRefusal,
  type FinanceRepository,
  type MoneyInput,
  type PayrollRepository,
  type RecurringRepository,
  type SupplierRow,
} from '@omnibridge/db';
import { acceptUpload, sniffType, UploadRejected, type FileStore } from '@omnibridge/files';
import type { JobQueue } from '@omnibridge/queue';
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
  paid_date_required: { path: 'paid_date', message: 'Enter the date it was paid.' },
  paid_date_unpaid: { path: 'paid_date', message: 'An unpaid expense has no paid date.' },
  vat_above_gross: { path: 'money.vat_pence', message: 'The VAT is more than the total.' },
  amount_too_large: { path: 'money.amount_pence', message: 'The amount is too large.' },
};

function refused(err: unknown): never {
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
  switch (err.code) {
    case 'reason_required':
      throw new ApiError({
        status: 422,
        code: 'reason_required',
        detail: 'Say why this is booked to a company other than the purchasing company.',
      });
    case 'same_company':
      throw new ApiError({
        status: 409,
        code: 'conflict',
        detail: 'The expense is already booked to that company.',
      });
    case 'duplicate_name':
      throw new ApiError({
        status: 409,
        code: 'conflict',
        detail: 'A supplier with that name already exists.',
      });
    default:
      throw new ApiError({ status: 404, code: 'not_found' });
  }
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
    attachment_count: e.attachmentCount,
    recurring_id: e.recurringId,
    overdue: e.overdue,
    created_at: e.createdAt.toISOString(),
    updated_at: e.updatedAt.toISOString(),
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

/** Leaves out what the request left out, so a patch changes only what it names. */
function given<T extends object>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

export function financeHandlers(options?: FinanceOptions): Handlers<typeof financeRoutes> {
  /** The import, recurring and payroll routes answer 404 until the second half builds them. */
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
  const { repo, files, queue } = options;

  const by = (session: { userId: string }, request: { ip: string }): FinanceActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });
  const patchExpense = async (
    tenant: TenantContext,
    who: FinanceActor,
    id: string,
    patch: ExpensePatch,
  ) => expense(await repo.updateExpense(tenant, who, id, patch).catch(refused));

  return {
    ...unbuilt,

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
          status: body.status,
          paidDate: body.paid_date,
        }),
      ),
    }),

    moveExpenseCompany: async ({ tenant, session, request, params, body }) => {
      const moved = await repo
        .moveExpense(tenant, by(session, request), params.expenseId, body.company_id, body.reason)
        .catch(refused);
      return { status: 200, body: expense(moved) };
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
        .catch(refused);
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
  };
}
