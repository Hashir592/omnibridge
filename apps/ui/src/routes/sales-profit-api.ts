/**
 * The Sales & Profit routes (T-2001) through the typed client. Reads only: the cluster editor is
 * not built yet.
 */
import { createApiClient, type components } from '@omnibridge/contract/client';
import type { ApiReply } from '../auth/api.ts';

type Schemas = components['schemas'];
export type ProfitSummary = Schemas['ProfitSummary'];
export type ProfitPoint = Schemas['ProfitPoint'];
export type ProfitFigures = Schemas['ProfitFigures'];
export type ProfitMoney = Schemas['ProfitMoney'];
export type ProfitBreakdownRow = Schemas['ProfitBreakdownRow'];
export type ProfitCluster = Schemas['ProfitCluster'];
export type OrderProfit = Schemas['OrderProfit'];
export type OrderProfitLine = Schemas['OrderProfitLine'];

export interface ProfitQuery {
  company_id?: string;
  period: Schemas['ProfitPeriodInput'];
  /** London days, YYYY-MM-DD, with the custom period only. */
  from?: string;
  to?: string;
  compare: Schemas['ProfitCompareInput'];
}
export type ProfitBreakdownBy = Schemas['ProfitBreakdownByInput'];

export interface ProfitBreakdownPage {
  items: ProfitBreakdownRow[];
  page: number;
  limit: number;
  total: number;
  totalCapped: boolean;
}

// As in auth/api.ts: same origin, and fetch looked up on each call.
const api = createApiClient({
  baseUrl: globalThis.location.origin,
  fetch: (input) => globalThis.fetch(input),
});

/** The body, or a thrown error that carries the status only. */
async function read<T>(call: Promise<{ data?: unknown; response: Response }>): Promise<T> {
  const { data, response } = await call;
  if (!response.ok) throw new Error(`sales-profit ${String(response.status)}`);
  return data as T;
}

export const profitApi = {
  summary: (q: ProfitQuery) =>
    read<ProfitSummary>(api.GET('/sales-profit', { params: { query: q } })),
  breakdown: (q: ProfitQuery & { by: ProfitBreakdownBy; page: number; limit: number }) =>
    read<ProfitBreakdownPage>(api.GET('/sales-profit/breakdown', { params: { query: q } })),
  /** Every row, on no page. Audited. */
  exportCsv: async (
    q: ProfitQuery & { by: ProfitBreakdownBy },
  ): Promise<Pick<ApiReply<Blob>, 'ok' | 'status' | 'body'>> => {
    const { data, response } = await api.GET('/sales-profit/breakdown/export', {
      params: { query: q },
      parseAs: 'blob',
    });
    return { ok: response.ok, status: response.status, body: data };
  },
  order: (orderId: string) =>
    read<OrderProfit>(api.GET('/orders/{orderId}/profit', { params: { path: { orderId } } })),
};
