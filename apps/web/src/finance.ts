import type { financeRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));

/**
 * M16 Finance I (T-1601). The contract comes first so the screens (T-0322) can be built against
 * it; until T-1601 builds a route it answers 503.
 */
export function financeHandlers(): Handlers<typeof financeRoutes> {
  return {
    listExpenseCategories: unavailable,
    listSuppliers: unavailable,
    createSupplier: unavailable,
    updateSupplier: unavailable,
    getSupplierBankDetails: unavailable,
    setSupplierBankDetails: unavailable,
    listExpenses: unavailable,
    getExpense: unavailable,
    createExpense: unavailable,
    updateExpense: unavailable,
    moveExpenseCompany: unavailable,
    markExpensePaid: unavailable,
    deleteExpense: unavailable,
    uploadExpenseAttachment: unavailable,
    getExpenseAttachmentLink: unavailable,
    deleteExpenseAttachment: unavailable,
    previewExpenseImport: unavailable,
    commitExpenseImport: unavailable,
    getExpenseImportTemplate: unavailable,
    listRecurringExpenses: unavailable,
    createRecurringExpense: unavailable,
    updateRecurringExpense: unavailable,
    pauseRecurringExpense: unavailable,
    resumeRecurringExpense: unavailable,
    endRecurringExpense: unavailable,
    listEmployees: unavailable,
    createEmployee: unavailable,
    updateEmployee: unavailable,
    listPayroll: unavailable,
    createPayrollRecord: unavailable,
    updatePayrollRecord: unavailable,
    deletePayrollRecord: unavailable,
  };
}
