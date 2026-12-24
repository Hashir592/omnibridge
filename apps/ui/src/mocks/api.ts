/**
 * MOCK-ONLY data access for the T-0301 mock-ups. These routes are PROPOSED SHAPES that the
 * contract does not have yet, so the typed client cannot reach them. Each function is replaced by
 * an `api.GET(...)` call from @omnibridge/contract/client once S3 builds the real route.
 */
import type { AdsOverview } from './ads.ts';
import type { Pnl, VatCompany } from './finance.ts';
import type { SkuDetail, SkuPage, UnmappedPage } from './stock.ts';
import type { OrderDetail } from './types.ts';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${path} returned ${String(res.status)}`);
  return (await res.json()) as T;
}

export const mockApi = {
  order: (id: string) => getJson<OrderDetail>(`/api/mock/orders/${encodeURIComponent(id)}`),

  // T-0305 client preview (PROPOSED SHAPES).
  skus: (params: Params) => getJson<SkuPage | UnmappedPage>(`/api/mock/stock/skus?${qs(params)}`),
  sku: (id: string) => getJson<SkuDetail>(`/api/mock/stock/skus/${encodeURIComponent(id)}`),
  vat: (companyId: string) =>
    getJson<VatCompany>(`/api/mock/finance/vat/${encodeURIComponent(companyId)}`),
  pnl: (params: Params) => getJson<Pnl>(`/api/mock/finance/pnl?${qs(params)}`),
  ads: (params: Params) => getJson<AdsOverview>(`/api/mock/advertising?${qs(params)}`),

  // T-0306 client changes (PROPOSED SHAPES).
  removeFromGroup: (groupId: string, orderId: string, reason: string) =>
    send<undefined>(
      'POST',
      `/api/mock/order-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(orderId)}/remove`,
      { reason },
    ),
  dismissGroup: (groupId: string, reason: string) =>
    send<undefined>('POST', `/api/mock/order-groups/${encodeURIComponent(groupId)}/dismiss`, {
      reason,
    }),
};

type Params = Record<string, string | number | undefined>;

function qs(params: Params): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  return q.toString();
}

/** A mock POST answer: the parsed body (JSON or problem+json) plus status and headers. */
export interface MockReply<T> {
  ok: boolean;
  status: number;
  body: T | MockProblem | undefined;
  retryAfter: number | undefined;
}

export interface MockProblem {
  code: string;
  detail?: string;
  errors?: Array<{ path: string; message: string }>;
}

async function send<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<MockReply<T>> {
  const res = await fetch(path, {
    method,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  const retry = Number(res.headers.get('retry-after'));
  return {
    ok: res.ok,
    status: res.status,
    body: text ? (JSON.parse(text) as T | MockProblem) : undefined,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
  };
}
