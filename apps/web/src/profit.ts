import type { profitRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M20 Sales & Profit (T-2001). The contract comes first; every call is off. */
export function profitHandlers(): Handlers<typeof profitRoutes> {
  return {
    getProfitSummary: notFound,
    listProfitBreakdown: notFound,
    exportProfitBreakdown: notFound,
    listProfitClusters: notFound,
    createProfitCluster: notFound,
    updateProfitCluster: notFound,
    deleteProfitCluster: notFound,
    getOrderProfit: notFound,
  };
}
