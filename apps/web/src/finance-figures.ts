import type { financeFigureRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M17 VAT settlement, P&L, reports and finance settings (T-1702). The contract comes first; every call is off. */
export function financeFigureHandlers(): Handlers<typeof financeFigureRoutes> {
  return {
    listVatPeriods: notFound,
    confirmVatCycle: notFound,
    getVatSettlement: notFound,
    listVatRows: notFound,
    fileVatPeriod: notFound,
    unlockVatPeriod: notFound,
    getProfitAndLoss: notFound,
    listProfitAndLossRows: notFound,
    exportFinanceReport: notFound,
    exportExpenseAttachments: notFound,
    exportXeroJournals: notFound,
    getXeroAccounts: notFound,
    updateXeroAccounts: notFound,
    getFinanceSettings: notFound,
    updateFinanceSettings: notFound,
    setChannelVat: notFound,
  };
}
