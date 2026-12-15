import type { financeRoutes } from '@omnibridge/contract';
import { ApiError, type TenantContext } from '@omnibridge/core';
import type { FinanceRepository } from '@omnibridge/db';
import type { FileStore } from '@omnibridge/files';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

export interface FinanceOptions {
  repo: FinanceRepository;
  files: FileStore;
  /** Queues the virus scan of an uploaded file (SEC-2). */
  scan: (ctx: TenantContext, fileId: string) => Promise<void>;
}

/**
 * M16 Finance I (T-1601). The contract comes first so the screens (T-0322) can be built against
 * it; until T-1601 builds a route it answers 404, as every module does before it is wired.
 */
export function financeHandlers(): Handlers<typeof financeRoutes> {
  return {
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
}
