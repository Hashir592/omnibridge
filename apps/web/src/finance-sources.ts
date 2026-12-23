import type { financeSourceRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M17 channel fees, payouts and transfers (T-1701). The contract comes first; every call is off. */
export function financeSourceHandlers(): Handlers<typeof financeSourceRoutes> {
  return {
    listFinanceSources: notFound,
    listChannelFees: notFound,
    listFeeTypes: notFound,
    setFeeType: notFound,
    listChannelInvoiceVat: notFound,
    setChannelInvoiceVat: notFound,
    listPayouts: notFound,
    getPayout: notFound,
    listTransfers: notFound,
    getTransfer: notFound,
    createTransfer: notFound,
    updateTransfer: notFound,
    deleteTransfer: notFound,
    decideTransferDraft: notFound,
    downloadTransferPdf: notFound,
  };
}
