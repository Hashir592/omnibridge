/**
 * MSW handlers (T-0301). Everything under /api/mock/* is a PROPOSED SHAPE (mock only); /healthz
 * matches the real contract route. Lists page at 50 rows, as the server will (DIRECTION §5).
 */
import type { Health } from '@omnibridge/contract/client';
import type { CompanyEdit } from '../auth/api.ts';
import { passthrough } from 'msw';
import { HttpResponse, http } from 'msw/http';
import { daysFromToday } from '../lib/format.ts';
import { authHandlers } from './auth.ts';
import { catalogueHandlers } from './catalogue.ts';
import { stockHandlers } from './stockApi.ts';
import { ordersHandlers } from './ordersApi.ts';
import { shippingHandlers } from './shippingApi.ts';
import { websiteHandlers } from './websiteApi.ts';
import { connectionHandlers } from './connections.ts';
import { financeHandlers } from './financeApi.ts';
import { orders } from './data.ts';
import { orderDetail } from './detail.ts';
import { computeGroups, dismissGroup, removeFromGroup } from './groups.ts';
import { homeSummary } from './home.ts';
import { orderPage } from './orderList.ts';
import { profitHandlers } from './profitApi.ts';
import { platformHandlers } from './platform.ts';
import { previewHandlers } from './preview-handlers.ts';
import { channelOn, currentSession } from './session.ts';
import type { Channel, OrderRow } from './types.ts';

/** Mock of the ORD-5 audit: every full PII view is recorded (user, order, time). */
export const piiViewLog: Array<{ user: string; orderId: string; at: string }> = [];

function permitted(companyParam: string | null): OrderRow[] {
  const allowed = new Set(currentSession().companies.map((c) => c.id));
  // "Combined" means the user's permitted companies only (invariant 4).
  return orders.filter(
    (o) =>
      allowed.has(o.companyId) &&
      channelOn(o.channel) &&
      (!companyParam || companyParam === 'all' || o.companyId === companyParam),
  );
}

const companyEdits = new Map<string, CompanyEdit>();
let workspaceSettings = { group_midnight_grace_hours: 3 };

/** GET /companies/:id as the real route answers: admins only, 404 for any other company. */
function companyReply(id: string) {
  if (!currentSession().user.isAdmin)
    return HttpResponse.json({ code: 'forbidden' }, { status: 403 });
  const c = currentSession().companies.find((x) => x.id === id);
  if (!c) return HttpResponse.json({ code: 'not_found' }, { status: 404 });
  return HttpResponse.json({
    id,
    legal_name: `${c.tradingName} Ltd`,
    trading_name: c.tradingName,
    company_number: '01234567',
    vat_number: 'GB123456789',
    registered_address: {
      line1: '1 Example Street',
      city: 'Leeds',
      postcode: 'LS1 1AA',
      country: 'GB',
    },
    badge_colour: c.badgeColour,
    ...companyEdits.get(id),
    vat_period: 'stagger_1',
    is_fulfilment_provider: id === 'co_1',
    is_purchasing_company: id === 'co_1',
  });
}

const hasOrdersTab = () => {
  const s = currentSession();
  return s.tabs.includes('orders') || s.tabs.includes('shipping');
};

export const handlers = [
  // A page load (the browser asking for a document) is never an API call: Vite serves the SPA.
  // Without this, typing /users or /users/access-reviews into the address bar would get the
  // mock's JSON for GET /users or GET /access-reviews once the service worker is in control.
  http.all('*', ({ request }) =>
    request.mode === 'navigate' || (request.headers.get('accept') ?? '').includes('text/html')
      ? passthrough()
      : undefined,
  ),
  ...authHandlers,
  ...platformHandlers,
  ...connectionHandlers,
  ...catalogueHandlers,
  ...stockHandlers,
  ...ordersHandlers,
  ...profitHandlers,
  ...shippingHandlers,
  ...websiteHandlers,
  ...financeHandlers,
  ...previewHandlers,

  // The workspace settings an admin changes (T-0902).
  http.get('*/api/workspace/settings', () => HttpResponse.json(workspaceSettings)),
  http.put('*/api/workspace/settings', async ({ request }) => {
    workspaceSettings = (await request.json()) as typeof workspaceSettings;
    return HttpResponse.json(workspaceSettings);
  }),

  // GET /companies (TEN-5): the user's permitted companies only, as the real route answers.
  http.get('*/api/companies', () =>
    HttpResponse.json({
      items: currentSession().companies.map((c) => ({
        id: c.id,
        legal_name: companyEdits.get(c.id)?.legal_name ?? `${c.tradingName} Ltd`,
        trading_name: c.tradingName,
        company_number: null,
        vat_number: null,
        vat_period: 'stagger_1',
        is_fulfilment_provider: c.id === 'co_1',
        is_purchasing_company: c.id === 'co_1',
        badge_colour: c.badgeColour,
      })),
    }),
  ),
  // Edit company (TEN-2): admins, and their own companies only. An edit lives until a full reload.
  http.get('*/api/companies/:id', ({ params }) => companyReply(String(params.id))),
  http.put('*/api/companies/:id', async ({ params, request }) => {
    const id = String(params.id);
    const body = (await request.json()) as CompanyEdit;
    const c = currentSession().companies.find((x) => x.id === id);
    if (c && currentSession().user.isAdmin) {
      companyEdits.set(id, body);
      c.tradingName = body.trading_name;
      c.badgeColour = body.badge_colour;
    }
    return companyReply(id);
  }),

  http.get('*/healthz', () =>
    HttpResponse.json<Health>({ status: 'ok', db_main: 'ok', db_pii: 'ok', version: 'mock' }),
  ),

  http.get('*/api/mock/home', ({ request }) =>
    HttpResponse.json(
      homeSummary(permitted(new URL(request.url).searchParams.get('company')), currentSession()),
    ),
  ),

  // C1 (HOME-3): the latest 10 orders placed today (London day) on one channel. No buyer details.
  http.get('*/api/mock/home/today-orders', ({ request }) => {
    if (!currentSession().tabs.includes('orders'))
      return HttpResponse.json({ code: 'forbidden' }, { status: 403 });
    const p = new URL(request.url).searchParams;
    const channel = p.get('channel') as Channel | null;
    const today = permitted(p.get('company')).filter(
      (o) => o.channel === channel && daysFromToday(o.placedAt) === 0,
    );
    return HttpResponse.json({
      total: today.length,
      channelAccountIds: [...new Set(today.map((o) => o.channelAccountId))],
      items: today.slice(0, 10).map((o) => ({
        id: o.id,
        ref: o.ref,
        placedAt: o.placedAt,
        companyId: o.companyId,
        totalPence: o.totalPence,
        status: o.status,
      })),
    });
  }),

  http.get('*/api/mock/orders', ({ request }) => {
    const p = new URL(request.url).searchParams;
    return HttpResponse.json(orderPage(permitted(p.get('company')), p));
  }),

  // Full detail incl. buyer PII: only for users with the Orders or Shipping tab on a permitted company.
  http.get('*/api/mock/orders/:id', ({ params }) => {
    const session = currentSession();
    const o = orders.find((x) => x.id === params.id);
    if (!o || !hasOrdersTab() || !session.companies.some((c) => c.id === o.companyId)) {
      return HttpResponse.json({ code: 'not_found' }, { status: 404 });
    }
    piiViewLog.push({ user: session.user.name, orderId: o.id, at: new Date().toISOString() });
    const scope = permitted(null);
    const group = computeGroups(scope).find((g) => g.memberIds.includes(o.id));
    const sameBuyer = (group?.memberIds ?? [])
      .filter((id) => id !== o.id)
      .flatMap((id) => {
        const m = scope.find((x) => x.id === id);
        return m ? [{ id: m.id, ref: m.ref, placedAt: m.placedAt, totalPence: m.totalPence }] : [];
      });
    return HttpResponse.json({ ...orderDetail(o), sameBuyer });
  }),

  // C3 addition: take one order out of its group (it then ships on its own).
  http.post('*/api/mock/order-groups/:id/members/:orderId/remove', async ({ params, request }) => {
    if (!hasOrdersTab()) return HttpResponse.json({ code: 'forbidden' }, { status: 403 });
    const body = (await request.json()) as { reason?: string };
    return removeFromGroup(
      permitted(null),
      String(params.id),
      String(params.orderId),
      body.reason?.trim() || 'Ships separately',
    )
      ? new HttpResponse(null, { status: 204 })
      : HttpResponse.json({ code: 'not_found' }, { status: 404 });
  }),

  // C3: "Not the same buyer" dismisses a group for good; the reason goes to the audit log.
  http.post('*/api/mock/order-groups/:id/dismiss', async ({ params, request }) => {
    if (!hasOrdersTab()) return HttpResponse.json({ code: 'forbidden' }, { status: 403 });
    const body = (await request.json()) as { reason?: string };
    if (!body.reason?.trim())
      return HttpResponse.json(
        { code: 'validation_failed', errors: [{ path: 'reason', message: 'required' }] },
        { status: 422 },
      );
    return dismissGroup(permitted(null), String(params.id), body.reason)
      ? new HttpResponse(null, { status: 204 })
      : HttpResponse.json({ code: 'not_found' }, { status: 404 });
  }),
];
