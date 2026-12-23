/**
 * MSW handlers for the T-0305 client preview screens. Every route here is a PROPOSED SHAPE
 * (docs/DECISIONS.md, PS for T-0305). Each one mirrors the server's checks: the tab must be
 * ticked (PERM-3), admin pages need an admin (PERM-4), and data covers permitted companies only.
 */
import { HttpResponse, http } from 'msw/http';
import { adsOverview } from './ads.ts';
import { userHandlers } from './admin.ts';
import { privacyHandlers } from './privacy.ts';
import { auditHandlers } from './audit.ts';
import { pnl, vatFor } from './finance.ts';
import { forecastPage } from './forecast.ts';
import { amazonHealthHandlers } from './amazonHealthApi.ts';
import { amazonMessagesHandlers } from './amazonMessagesApi.ts';
import { ebayServiceHandlers } from './ebayServiceApi.ts';
import { notificationHandlers } from './notifications.ts';
import { profitSummary } from './profit.ts';
import { currentSession } from './session.ts';
import { skuDetail, skuPage } from './stock.ts';
import { notes, reminders } from './tools.ts';
import type { Tab } from './types.ts';

const forbidden = () => HttpResponse.json({ code: 'forbidden' }, { status: 403 });

/** The permitted company ids, or null when the user lacks the tab. */
function gate(tab: Tab | 'admin'): Set<string> | null {
  const s = currentSession();
  const ok = tab === 'admin' ? s.user.isAdmin : s.tabs.includes(tab);
  return ok ? new Set(s.companies.map((c) => c.id)) : null;
}

const params = (request: Request) => new URL(request.url).searchParams;

export const previewHandlers = [
  http.get('*/api/mock/stock/skus', ({ request }) => {
    const allowed = gate('stock-catalogue');
    return allowed ? HttpResponse.json(skuPage(allowed, params(request))) : forbidden();
  }),
  http.get('*/api/mock/stock/skus/:id', ({ params: p }) => {
    const allowed = gate('stock-catalogue');
    if (!allowed) return forbidden();
    const d = skuDetail(allowed, String(p.id));
    return d ? HttpResponse.json(d) : HttpResponse.json({ code: 'not_found' }, { status: 404 });
  }),

  http.get('*/api/mock/sales-profit', ({ request }) => {
    const allowed = gate('sales-profit');
    return allowed ? HttpResponse.json(profitSummary(allowed, params(request))) : forbidden();
  }),

  http.get('*/api/mock/finance/vat/:companyId', ({ params: p }) => {
    const allowed = gate('finance');
    if (!allowed) return forbidden();
    const v = vatFor(allowed, String(p.companyId));
    return v ? HttpResponse.json(v) : HttpResponse.json({ code: 'not_found' }, { status: 404 });
  }),
  http.get('*/api/mock/finance/pnl', ({ request }) => {
    const allowed = gate('finance');
    return allowed ? HttpResponse.json(pnl(allowed, params(request))) : forbidden();
  }),

  // The real T-1802 routes: Amazon health, feedback and review requests (T-0327).
  ...amazonHealthHandlers,
  // The real T-1502 routes: eBay messages, feedback and health (T-0328).
  ...ebayServiceHandlers,
  // The T-1803 routes: Amazon buyer messages and their set-up (T-0329).
  ...amazonMessagesHandlers,

  // Wave 2
  http.get('*/api/mock/advertising', ({ request }) => {
    const allowed = gate('advertising');
    return allowed ? HttpResponse.json(adsOverview(allowed, params(request))) : forbidden();
  }),
  http.get('*/api/mock/forecasting', ({ request }) =>
    gate('forecasting') ? HttpResponse.json(forecastPage(params(request))) : forbidden(),
  ),
  http.get('*/api/mock/reminders', () =>
    gate('reminders') ? HttpResponse.json(reminders) : forbidden(),
  ),
  http.get('*/api/mock/notes', () => (gate('notes') ? HttpResponse.json(notes) : forbidden())),
  // The real audit routes (AUD-4, T-0323).
  ...auditHandlers,
  // The real route since T-0204 (GET /users); the mock answers it for the preview.
  ...userHandlers,
  // The real notification routes (T-0501, T-0502): the bell, the centre and the email choices.
  ...notificationHandlers,
  // The real T-0404 routes (erasure and access requests), the certificate and GET /jobs/:id.
  ...privacyHandlers,
];
