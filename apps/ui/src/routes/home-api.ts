/** The Home routes (T-2002: HOME-1 to HOME-3) through the typed client. Reads only. */
import { createApiClient, type components, type paths } from '@omnibridge/contract/client';
import type { Channel } from '../app/types.ts';

/** Orders come from a sales channel; the contract's Provider also names the carriers and Ads. */
export type Provider = Channel;
export type Home = Omit<components['schemas']['Home'], 'orders_today'> & {
  orders_today: Array<{
    provider: Provider;
    count: components['schemas']['CappedCount'];
  }> | null;
};
export type HomeAlert = components['schemas']['HomeAlert'];
export type HomeAlertKind = components['schemas']['HomeAlertKind'];
export type HomeTaskKind = components['schemas']['HomeTaskKind'];
export type HomeOrder = components['schemas']['HomeOrder'];
export type HomeOrders =
  paths['/home/orders-today']['get']['responses'][200]['content']['application/json'];

// fetch is looked up on each call, as in auth/api.ts: the mock-ups may replace it after this loads.
const api = createApiClient({
  baseUrl: globalThis.location.origin,
  fetch: (input) => globalThis.fetch(input),
});

const company = (companyId: string | undefined) =>
  companyId === undefined ? {} : { company_id: companyId };

/** `companyId` undefined is Combined: the user's permitted companies (invariant 4). */
export const homeApi = {
  home: async (companyId: string | undefined): Promise<Home> => {
    const { data, response } = await api.GET('/home', { params: { query: company(companyId) } });
    if (!data) throw new Error(`home ${String(response.status)}`);
    return data as Home;
  },
  /** HOME-3: the latest 10 orders of a channel today; no buyer detail is in the answer. */
  ordersToday: async (provider: Provider, companyId: string | undefined): Promise<HomeOrders> => {
    const { data, response } = await api.GET('/home/orders-today', {
      params: { query: { provider, ...company(companyId) } },
    });
    if (!data) throw new Error(`orders today ${String(response.status)}`);
    return data;
  },
};
