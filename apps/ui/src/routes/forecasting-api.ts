/** The Forecasting routes (T-2002: FC-1, FC-2) through the typed client. Reads only. */
import { createApiClient, type components, type paths } from '@omnibridge/contract/client';
import type { PageSize } from '../lib/paging.ts';

export type ForecastRow = components['schemas']['ForecastRow'];
export type ForecastView = components['schemas']['ForecastView'];
export type ForecastPage =
  paths['/forecasting']['get']['responses'][200]['content']['application/json'];

export interface ForecastFilter {
  view: ForecastView;
  q: string | undefined;
}

// fetch is looked up on each call, as in auth/api.ts: the mock-ups may replace it after this loads.
const api = createApiClient({
  baseUrl: globalThis.location.origin,
  fetch: (input) => globalThis.fetch(input),
});

const filter = ({ view, q }: ForecastFilter) => ({ view, ...(q === undefined ? {} : { q }) });

export const forecastApi = {
  list: async (ask: ForecastFilter & { page: number; limit: PageSize }): Promise<ForecastPage> => {
    const { data, response } = await api.GET('/forecasting', {
      params: { query: { ...filter(ask), page: ask.page, limit: ask.limit } },
    });
    if (!data) throw new Error(`forecast ${String(response.status)}`);
    return data;
  },
  /** FC-2: the same rows on no page. The export is audited. */
  exportCsv: async (ask: ForecastFilter): Promise<Blob> => {
    const { data, response } = await api.GET('/forecasting/export', {
      params: { query: filter(ask) },
      parseAs: 'blob',
    });
    if (!data) throw new Error(`forecast export ${String(response.status)}`);
    return data;
  },
};
