import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
  useMatches,
} from '@tanstack/react-router';
import { AppStateProvider } from './app/session.tsx';
import { Shell } from './components/Shell.tsx';
import { NotFoundPage } from './routes/not-found.tsx';
import type { ConnectionsSearch } from './routes/connections/page.tsx';
import type { OrdersSearch } from './routes/orders.tsx';
import type { ReturnsSearch } from './routes/returns.tsx';
import type { ShippingSearch } from './routes/shipping/desk.tsx';
import type { AdsSearch } from './routes/advertising.tsx';
import { isAction, isRecord, type AuditSearch } from './routes/audit-rules.ts';
import type { AmazonFeedbackSearch } from './routes/service/amazon-feedback.tsx';
import type { AmazonInboxSearch } from './routes/service/amazon-messages.tsx';
import type { EbayFeedbackSearch } from './routes/service/ebay-feedback.tsx';
import type { EbayInboxSearch } from './routes/service/ebay-messages.tsx';
import type { VatSearch } from './routes/finance/vat.tsx';
import type { FeesSearch } from './routes/finance/fees.tsx';
import type { PayoutsSearch, PayoutSearch } from './routes/finance/payouts.tsx';
import type { PnlSearch } from './routes/finance/profit-and-loss.tsx';
import type { TransfersSearch } from './routes/finance/transfers.tsx';
import { rangeSearch, type RangeSearch } from './routes/finance/figures-rules.ts';
import type { EmployeesSearch } from './routes/finance/employees.tsx';
import type { ExpensesSearch } from './routes/finance/expenses.tsx';
import type { PayrollSearch } from './routes/finance/payroll.tsx';
import type { RecurringSearch } from './routes/finance/recurring.tsx';
import type { SuppliersSearch } from './routes/finance/suppliers.tsx';
import type { ForecastSearch } from './routes/forecasting.tsx';
import type { NotesSearch } from './routes/notes.tsx';
import type { NotificationsSearch } from './routes/notifications.tsx';
import type { RemindersSearch } from './routes/reminders.tsx';
import type { PlatformSearch } from './routes/platform/console.tsx';
import { isLaterStep, isSection, isSetup } from './routes/platform/rules.ts';
import type { SettingsSearch } from './routes/settings.tsx';
import { salesProfitSearch } from './routes/sales-profit-rules.ts';
import type { StockSearch } from './routes/stock/list.tsx';
import type { MovementsSearch } from './routes/stock/movements.tsx';
import type { ListingsSearch } from './routes/catalogue/listings.tsx';
import type { SkusSearch } from './routes/catalogue/skus.tsx';

const VIEWS = new Set(['all', 'awaiting', 'overdue', 'today', 'attention']);
const ORDER_STATUSES = [
  'pending_payment',
  'awaiting_dispatch',
  'label_created',
  'dispatched',
  'delivered',
  'cancelled',
  'partly_refunded',
  'refunded',
  'returned',
] as const;
const ORDER_FLAGS = [
  'oversold',
  'unmapped',
  'address_shortened',
  'tracking_not_confirmed',
  'fba',
  'address_changed_after_label',
] as const;
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

// Auth screens (T-0303) are marked `staticData: { bare: true }` and render without the app shell.
// The signed-in app state (session, company) lives only inside the shell, so the auth screens
// never ask for a session.
function Root() {
  const bare = useMatches({ select: (ms) => ms.some((m) => m.staticData.bare === true) });
  return bare ? (
    <Outlet />
  ) : (
    <AppStateProvider>
      <Shell />
    </AppStateProvider>
  );
}

const root = createRootRoute({ component: Root });

const home = createRoute({
  getParentRoute: () => root,
  path: '/',
  component: lazyRouteComponent(() => import('./routes/home.tsx'), 'HomePage'),
});

const orders = createRoute({
  getParentRoute: () => root,
  path: '/orders',
  // Filters live in the URL so a filtered list can be shared (DIRECTION §4).
  validateSearch: (s: Record<string, unknown>): OrdersSearch => {
    const view = str(s.view);
    const out: OrdersSearch = {};
    if (view && VIEWS.has(view)) out.view = view as NonNullable<OrdersSearch['view']>;
    const q = str(s.q);
    if (q) out.q = q;
    const channel = str(s.channel);
    if (channel) out.channel = channel;
    const provider = oneOf(s.provider, ['amazon', 'ebay', 'website'] as const);
    if (provider) out.provider = provider;
    const status = oneOf(s.status, ORDER_STATUSES);
    if (status) out.status = status;
    const flag = oneOf(s.flag, ORDER_FLAGS);
    if (flag) out.flag = flag;
    for (const k of ['from', 'to'] as const) {
      const v = str(s[k]);
      if (v && DAY.test(v)) out[k] = v;
    }
    if (s.placed === 'today') out.placed = 'today';
    const page = Number(s.page);
    if (Number.isInteger(page) && page > 1) out.page = page;
    const size = Number(s.size);
    if (size === 20 || size === 100) out.size = size;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/orders.tsx'), 'OrdersPage'),
});

// ORD-7: refunds from every channel (T-0318). A static path, so it wins over /orders/$orderId.
const returns = createRoute({
  getParentRoute: () => root,
  path: '/orders/returns',
  validateSearch: (s: Record<string, unknown>): ReturnsSearch => {
    const out: ReturnsSearch = {};
    const channel = str(s.channel);
    if (channel) out.channel = channel;
    for (const k of ['from', 'to'] as const) {
      const v = str(s[k]);
      if (v && DAY.test(v)) out[k] = v;
    }
    const page = Number(s.page);
    if (Number.isInteger(page) && page > 1) out.page = page;
    const size = Number(s.size);
    if (size === 20 || size === 100) out.size = size;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/returns.tsx'), 'ReturnsPage'),
});

const orderDetail = createRoute({
  getParentRoute: () => root,
  path: '/orders/$orderId',
  component: lazyRouteComponent(() => import('./routes/order-detail.tsx'), 'OrderDetailPage'),
});

const shipping = createRoute({
  getParentRoute: () => root,
  path: '/shipping',
  validateSearch: (s: Record<string, unknown>): ShippingSearch => {
    const out: ShippingSearch = {};
    const due = oneOf(s.due, ['overdue', 'today', 'tomorrow'] as const);
    if (due) out.due = due;
    const ch = str(s.channel);
    if (ch) out.channel = ch;
    // Ticked on the order list: ids only, never buyer details.
    const ids = str(s.orders);
    if (ids && /^[\w-]+(,[\w-]+){0,199}$/.test(ids)) out.orders = ids;
    const page = Number(s.page);
    if (Number.isInteger(page) && page > 1) out.page = page;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/shipping/desk.tsx'), 'ShippingPage'),
});
// T-0320: the Shipping tab's other pages (static paths, under the same tab).
const shippingReconcile = createRoute({
  getParentRoute: () => root,
  path: '/shipping/reconcile',
  component: lazyRouteComponent(() => import('./routes/shipping/reconcile.tsx'), 'ReconcilePage'),
});
const shippingRules = createRoute({
  getParentRoute: () => root,
  path: '/shipping/rules',
  component: lazyRouteComponent(
    () => import('./routes/shipping/rulesPage.tsx'),
    'ShippingRulesPage',
  ),
});
const shippingSettings = createRoute({
  getParentRoute: () => root,
  path: '/shipping/settings',
  component: lazyRouteComponent(
    () => import('./routes/shipping/settings.tsx'),
    'ShippingSettingsPage',
  ),
});

const pageParams = (s: Record<string, unknown>) => {
  const out: { page?: number; size?: 20 | 100 } = {};
  const page = Number(s.page);
  if (Number.isInteger(page) && page > 1) out.page = page;
  const size = Number(s.size);
  if (size === 20 || size === 100) out.size = size;
  return out;
};
const oneOf = <T extends string>(v: unknown, xs: readonly T[]): T | undefined =>
  typeof v === 'string' && (xs as readonly string[]).includes(v) ? (v as T) : undefined;

// T-0317 stock screens on the M09 routes. 'unmapped' is an old link: the page sends it to Listings.
const STOCK_VIEWS = ['oversold', 'sync', 'ebay_stale', 'manual', 'bundles', 'unmapped'] as const;
const stock = createRoute({
  getParentRoute: () => root,
  path: '/stock',
  validateSearch: (s: Record<string, unknown>): StockSearch => {
    const out: StockSearch = { ...pageParams(s) };
    const view = oneOf(s.view, STOCK_VIEWS);
    if (view) out.view = view;
    const q = str(s.q);
    if (q) out.q = q;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/stock/list.tsx'), 'StockPage'),
});
const MOVEMENT_KINDS = [
  'reserve',
  'release',
  'dispatch',
  'return',
  'stock_in',
  'adjust',
  'stock_take',
  'allocation',
] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const stockMovements = createRoute({
  getParentRoute: () => root,
  path: '/stock/movements',
  validateSearch: (s: Record<string, unknown>): MovementsSearch => {
    const out: MovementsSearch = { ...pageParams(s) };
    const sku = str(s.sku);
    if (sku) out.sku = sku;
    const kind = oneOf(s.kind, MOVEMENT_KINDS);
    if (kind) out.kind = kind;
    const source = oneOf(s.source, ['order', 'user', 'system'] as const);
    if (source) out.source = source;
    for (const k of ['from', 'to'] as const) {
      const v = str(s[k]);
      if (v && DAY.test(v)) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/stock/movements.tsx'), 'MovementsPage'),
});
const stockBuffers = createRoute({
  getParentRoute: () => root,
  path: '/stock/buffers',
  component: lazyRouteComponent(() => import('./routes/stock/buffers.tsx'), 'BuffersPage'),
});
// T-0316 catalogue screens on the M08 routes (static paths win over /stock/$skuId).
const catalogueSkus = createRoute({
  getParentRoute: () => root,
  path: '/stock/skus',
  validateSearch: (s: Record<string, unknown>): SkusSearch => {
    const out: SkusSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['active', 'inactive', 'bundles'] as const);
    if (view) out.view = view;
    const q = str(s.q);
    if (q) out.q = q;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/catalogue/skus.tsx'), 'SkusPage'),
});
const catalogueSku = createRoute({
  getParentRoute: () => root,
  path: '/stock/skus/$skuId',
  component: lazyRouteComponent(() => import('./routes/catalogue/sku-detail.tsx'), 'SkuDetailPage'),
});
const catalogueListings = createRoute({
  getParentRoute: () => root,
  path: '/stock/listings',
  validateSearch: (s: Record<string, unknown>): ListingsSearch => {
    const out: ListingsSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['mapped', 'all'] as const);
    if (view) out.view = view;
    for (const k of ['q', 'account'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/catalogue/listings.tsx'), 'ListingsPage'),
});
const vatRates = createRoute({
  getParentRoute: () => root,
  path: '/stock/vat-rates',
  component: lazyRouteComponent(() => import('./routes/catalogue/vat-rates.tsx'), 'VatRatesPage'),
});
const stockDetail = createRoute({
  getParentRoute: () => root,
  path: '/stock/$skuId',
  component: lazyRouteComponent(() => import('./routes/stock/detail.tsx'), 'StockDetailPage'),
});

/** A first and a last day of an address, each only when it is a day. */
const daysOf = (s: Record<string, unknown>): { from?: string; to?: string } => {
  const out: { from?: string; to?: string } = {};
  for (const k of ['from', 'to'] as const) {
    const v = str(s[k]);
    if (v && DAY.test(v)) out[k] = v;
  }
  return out;
};
// T-0330 Finance II screens on the M17 routes: the tab opens on VAT.
const finance = createRoute({
  getParentRoute: () => root,
  path: '/finance',
  validateSearch: (s: Record<string, unknown>): VatSearch & { section?: 'expenses' | 'pnl' } => {
    const out: VatSearch & { section?: 'expenses' | 'pnl' } = daysOf(s);
    const section = oneOf(s.section, ['expenses', 'pnl'] as const);
    if (section) out.section = section;
    const company = str(s.company);
    if (company) out.company = company;
    return out;
  },
  // Links from before T-0322 and T-0330 gave the expenses and the P&L a section of this page.
  beforeLoad: ({ search }) => {
    if (search.section === 'expenses')
      redirect({ to: '/finance/expenses', replace: true, throw: true });
    if (search.section === 'pnl')
      redirect({ to: '/finance/profit-and-loss', replace: true, throw: true });
  },
  component: lazyRouteComponent(() => import('./routes/finance/vat.tsx'), 'VatPage'),
});
const financePnl = createRoute({
  getParentRoute: () => root,
  path: '/finance/profit-and-loss',
  validateSearch: (s: Record<string, unknown>): PnlSearch => ({
    ...rangeSearch(s),
    ...(s.compare === true ? { compare: true as const } : {}),
  }),
  component: lazyRouteComponent(
    () => import('./routes/finance/profit-and-loss.tsx'),
    'ProfitAndLossPage',
  ),
});
const financeFees = createRoute({
  getParentRoute: () => root,
  path: '/finance/fees',
  validateSearch: (s: Record<string, unknown>): FeesSearch => {
    const out: FeesSearch = { ...pageParams(s), ...daysOf(s) };
    const view = oneOf(s.view, ['types', 'invoices'] as const);
    if (view) out.view = view;
    const vat = oneOf(s.vat, ['channel', 'derived', 'undecided'] as const);
    if (vat) out.vat = vat;
    for (const k of ['account', 'type'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/fees.tsx'), 'FeesPage'),
});
const financePayouts = createRoute({
  getParentRoute: () => root,
  path: '/finance/payouts',
  validateSearch: (s: Record<string, unknown>): PayoutsSearch => {
    const out: PayoutsSearch = { ...pageParams(s), ...daysOf(s) };
    const account = str(s.account);
    if (account) out.account = account;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/payouts.tsx'), 'PayoutsPage'),
});
const financePayout = createRoute({
  getParentRoute: () => root,
  path: '/finance/payouts/$payoutId',
  validateSearch: (s: Record<string, unknown>): PayoutSearch => {
    const out: PayoutSearch = { ...pageParams(s) };
    const kind = oneOf(s.kind, ['sale', 'refund', 'fee', 'reserve', 'other'] as const);
    if (kind) out.kind = kind;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/payouts.tsx'), 'PayoutDetailPage'),
});
const financeTransfers = createRoute({
  getParentRoute: () => root,
  path: '/finance/transfers',
  validateSearch: (s: Record<string, unknown>): TransfersSearch => {
    const out: TransfersSearch = { ...pageParams(s), ...daysOf(s) };
    const state = oneOf(s.state, ['draft', 'posted', 'dismissed', 'deleted'] as const);
    if (state) out.state = state;
    const type = oneOf(s.type, [
      'fulfilment_service',
      'overhead_recharge',
      'stock_recharge',
      'other',
    ] as const);
    if (type) out.type = type;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/transfers.tsx'), 'TransfersPage'),
});
const financeTransfer = createRoute({
  getParentRoute: () => root,
  path: '/finance/transfers/$transferId',
  component: lazyRouteComponent(
    () => import('./routes/finance/transfers.tsx'),
    'TransferDetailPage',
  ),
});
const financeReports = createRoute({
  getParentRoute: () => root,
  path: '/finance/reports',
  validateSearch: (s: Record<string, unknown>): RangeSearch => rangeSearch(s),
  component: lazyRouteComponent(() => import('./routes/finance/reports.tsx'), 'ReportsPage'),
});
const financeSettings = createRoute({
  getParentRoute: () => root,
  path: '/finance/settings',
  component: lazyRouteComponent(
    () => import('./routes/finance/settings.tsx'),
    'FinanceSettingsPage',
  ),
});
// T-0322 Finance I screens on the M16 routes (static paths win over /finance/expenses/$expenseId).
const financeExpenses = createRoute({
  getParentRoute: () => root,
  path: '/finance/expenses',
  validateSearch: (s: Record<string, unknown>): ExpensesSearch => {
    const out: ExpensesSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['unpaid', 'overdue', 'paid'] as const);
    if (view) out.view = view;
    for (const k of ['q', 'category', 'supplier'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v.slice(0, 100);
    }
    for (const k of ['from', 'to'] as const) {
      const v = str(s[k]);
      if (v && DAY.test(v)) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/expenses.tsx'), 'ExpensesPage'),
});
const financeImport = createRoute({
  getParentRoute: () => root,
  path: '/finance/expenses/import',
  component: lazyRouteComponent(() => import('./routes/finance/import.tsx'), 'ExpenseImportPage'),
});
const financeExpense = createRoute({
  getParentRoute: () => root,
  path: '/finance/expenses/$expenseId',
  component: lazyRouteComponent(
    () => import('./routes/finance/expense-detail.tsx'),
    'ExpenseDetailPage',
  ),
});
const financeRecurring = createRoute({
  getParentRoute: () => root,
  path: '/finance/recurring',
  validateSearch: (s: Record<string, unknown>): RecurringSearch => {
    const out: RecurringSearch = { ...pageParams(s) };
    const state = oneOf(s.state, ['active', 'paused', 'ended'] as const);
    if (state) out.state = state;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/recurring.tsx'), 'RecurringPage'),
});
const financeSuppliers = createRoute({
  getParentRoute: () => root,
  path: '/finance/suppliers',
  validateSearch: (s: Record<string, unknown>): SuppliersSearch => {
    const out: SuppliersSearch = { ...pageParams(s) };
    const q = str(s.q);
    if (q) out.q = q.slice(0, 100);
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/suppliers.tsx'), 'SuppliersPage'),
});
const financeEmployees = createRoute({
  getParentRoute: () => root,
  path: '/finance/employees',
  validateSearch: (s: Record<string, unknown>): EmployeesSearch => {
    const out: EmployeesSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['inactive', 'all'] as const);
    if (view) out.view = view;
    const q = str(s.q);
    if (q) out.q = q.slice(0, 100);
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/employees.tsx'), 'EmployeesPage'),
});
const financePayroll = createRoute({
  getParentRoute: () => root,
  path: '/finance/payroll',
  validateSearch: (s: Record<string, unknown>): PayrollSearch => {
    const out: PayrollSearch = { ...pageParams(s) };
    const month = str(s.month);
    if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) out.month = month;
    const employee = str(s.employee);
    if (employee) out.employee = employee;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/finance/payroll.tsx'), 'PayrollPage'),
});
// T-0327 on the T-1802 routes, T-0328 on the T-1502 ones: a page for each channel (HLT-3).
const accountHealth = createRoute({
  getParentRoute: () => root,
  path: '/account-health',
  component: lazyRouteComponent(
    () => import('./routes/health/amazon-health.tsx'),
    'AmazonHealthPage',
  ),
});
const ebayHealth = createRoute({
  getParentRoute: () => root,
  path: '/account-health/ebay',
  component: lazyRouteComponent(() => import('./routes/health/ebay-health.tsx'), 'EbayHealthPage'),
});
// The tab opens the eBay inbox. `c` is the open conversation: an ID, never buyer text.
const customerService = createRoute({
  getParentRoute: () => root,
  path: '/customer-service',
  validateSearch: (s: Record<string, unknown>): EbayInboxSearch => {
    const out: EbayInboxSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['unread', 'archived'] as const);
    if (view) out.view = view;
    for (const k of ['account', 'c'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(
    () => import('./routes/service/ebay-messages.tsx'),
    'EbayMessagesPage',
  ),
});
// T-0329 on the T-1803 routes (CS-6): a page of its own, never one list with eBay's.
const amazonMessages = createRoute({
  getParentRoute: () => root,
  path: '/customer-service/amazon-messages',
  validateSearch: (s: Record<string, unknown>): AmazonInboxSearch => {
    const out: AmazonInboxSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['unread', 'done'] as const);
    if (view) out.view = view;
    for (const k of ['account', 'c'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(
    () => import('./routes/service/amazon-messages.tsx'),
    'AmazonMessagesPage',
  ),
});
const ebayFeedback = createRoute({
  getParentRoute: () => root,
  path: '/customer-service/ebay-feedback',
  validateSearch: (s: Record<string, unknown>): EbayFeedbackSearch => {
    const out: EbayFeedbackSearch = { ...pageParams(s) };
    const account = str(s.account);
    if (account) out.account = account;
    const rating = oneOf(s.rating, ['positive', 'neutral', 'negative', 'withdrawn'] as const);
    if (rating) out.rating = rating;
    return out;
  },
  component: lazyRouteComponent(
    () => import('./routes/service/ebay-feedback.tsx'),
    'EbayFeedbackPage',
  ),
});
const amazonFeedback = createRoute({
  getParentRoute: () => root,
  path: '/customer-service/amazon-feedback',
  validateSearch: (s: Record<string, unknown>): AmazonFeedbackSearch => {
    const out: AmazonFeedbackSearch = { ...pageParams(s) };
    const account = str(s.account);
    if (account) out.account = account;
    const rating = oneOf(s.rating, ['positive', 'neutral', 'negative'] as const);
    if (rating) out.rating = rating;
    return out;
  },
  component: lazyRouteComponent(
    () => import('./routes/service/amazon-feedback.tsx'),
    'AmazonFeedbackPage',
  ),
});
const reviewRequests = createRoute({
  getParentRoute: () => root,
  path: '/customer-service/review-requests',
  component: lazyRouteComponent(
    () => import('./routes/service/review-requests.tsx'),
    'ReviewRequestsPage',
  ),
});
const usersFile = () => import('./routes/users.tsx');
const users = createRoute({
  getParentRoute: () => root,
  path: '/users',
  component: lazyRouteComponent(usersFile, 'UsersPage'),
});
const accessReviews = createRoute({
  getParentRoute: () => root,
  path: '/users/access-reviews',
  component: lazyRouteComponent(usersFile, 'AccessReviewsPage'),
});
const buyerData = createRoute({
  getParentRoute: () => root,
  path: '/users/buyer-data',
  component: lazyRouteComponent(() => import('./routes/buyer-data.tsx'), 'BuyerDataPage'),
});
const userDetail = createRoute({
  getParentRoute: () => root,
  path: '/users/$userId',
  component: lazyRouteComponent(usersFile, 'UserDetailPage'),
});
const connections = createRoute({
  getParentRoute: () => root,
  path: '/connections',
  // The OAuth return (T-0701): ?connected=<accountId> or ?error=<code>.
  validateSearch: (s: Record<string, unknown>): ConnectionsSearch => {
    const out: ConnectionsSearch = {};
    for (const k of ['connected', 'error'] as const) {
      const v = str(s[k]);
      if (v) out[k] = v.slice(0, 200);
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/connections/page.tsx'), 'ConnectionsPage'),
});

const auditLog = createRoute({
  getParentRoute: () => root,
  path: '/audit-log',
  validateSearch: (s: Record<string, unknown>): AuditSearch => {
    const out: AuditSearch = {};
    const user = str(s.user);
    if (user) out.user = user;
    if (isAction(s.action)) out.action = s.action;
    if (isRecord(s.record)) out.record = s.record;
    for (const k of ['from', 'to'] as const) {
      const v = str(s[k]);
      if (v && DAY.test(v)) out[k] = v;
    }
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/audit-log.tsx'), 'AuditLogPage'),
});
const settings = createRoute({
  getParentRoute: () => root,
  path: '/settings',
  validateSearch: (s: Record<string, unknown>): SettingsSearch => {
    const section = oneOf(s.section, ['companies', 'notifications', 'security'] as const);
    if (!section) return {};
    // T-0326: the company being edited, so Back and reload work.
    return section === 'companies' && typeof s.edit === 'string' && /^[\w-]{1,64}$/.test(s.edit)
      ? { section, edit: s.edit }
      : { section };
  },
  component: lazyRouteComponent(() => import('./routes/settings.tsx'), 'SettingsPage'),
});

// The notification centre (T-0312): every member has it, whatever tabs they have ticked. The id
// route is the link in an email (PS-031): it opens the centre on that notification.
const notificationsSearch = (s: Record<string, unknown>): NotificationsSearch => {
  const out: NotificationsSearch = {};
  if (s.view === 'email') out.view = 'email';
  const state = oneOf(s.state, ['unread', 'read', 'resolved'] as const);
  if (state) out.state = state;
  const severity = oneOf(s.severity, ['critical', 'warning', 'info'] as const);
  if (severity) out.severity = severity;
  return out;
};
const notificationCentre = lazyRouteComponent(
  () => import('./routes/notifications.tsx'),
  'NotificationsPage',
);
const notifications = createRoute({
  getParentRoute: () => root,
  path: '/notifications',
  validateSearch: notificationsSearch,
  component: notificationCentre,
});
const notificationLink = createRoute({
  getParentRoute: () => root,
  path: '/notifications/$notificationId',
  validateSearch: notificationsSearch,
  component: notificationCentre,
});

const reminders = createRoute({
  getParentRoute: () => root,
  path: '/reminders',
  validateSearch: (s: Record<string, unknown>): RemindersSearch => ({
    ...pageParams(s),
    ...(s.due === 'today' ? { due: 'today' } : {}),
  }),
  component: lazyRouteComponent(() => import('./routes/reminders.tsx'), 'RemindersPage'),
});
const notes = createRoute({
  getParentRoute: () => root,
  path: '/notes',
  validateSearch: (s: Record<string, unknown>): NotesSearch => {
    const n = str(s.n);
    return { ...pageParams(s), ...(n ? { n } : {}) };
  },
  component: lazyRouteComponent(() => import('./routes/notes.tsx'), 'NotesPage'),
});

const salesProfit = createRoute({
  getParentRoute: () => root,
  path: '/sales-profit',
  validateSearch: salesProfitSearch,
  component: lazyRouteComponent(() => import('./routes/sales-profit.tsx'), 'SalesProfitPage'),
});
const forecasting = createRoute({
  getParentRoute: () => root,
  path: '/forecasting',
  validateSearch: (s: Record<string, unknown>): ForecastSearch => {
    const out: ForecastSearch = { ...pageParams(s) };
    const view = oneOf(s.view, ['now', 'needs_settings', 'all'] as const);
    if (view) out.view = view;
    const q = str(s.q);
    if (q) out.q = q.slice(0, 100);
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/forecasting.tsx'), 'ForecastingPage'),
});

/**
 * The mock-up screens of modules that are not built yet (ADR-103). Development only: a production
 * build never calls this, so it drops the routes and their code. A module that lands moves its
 * route out of here and adds its screen to BUILT (app/nav.ts).
 */
function mockupRoutes() {
  const advertising = createRoute({
    getParentRoute: () => root,
    path: '/advertising',
    validateSearch: (s: Record<string, unknown>): AdsSearch => {
      const out: AdsSearch = {};
      const section = oneOf(s.section, ['rules', 'negatives'] as const);
      if (section) out.section = section;
      const days = Number(s.days);
      if (days === 7 || days === 14) out.days = days;
      return out;
    },
    component: lazyRouteComponent(() => import('./routes/advertising.tsx'), 'AdvertisingPage'),
  });
  return [advertising] as const;
}
// The empty list keeps the routes' types, so links between mock-up screens still type-check.
const mockups = import.meta.env.DEV
  ? mockupRoutes()
  : ([] as unknown as ReturnType<typeof mockupRoutes>);

const preview = [
  salesProfit,
  forecasting,
  stock,
  stockMovements,
  stockBuffers,
  catalogueSkus,
  catalogueSku,
  catalogueListings,
  vatRates,
  stockDetail,
  finance,
  financePnl,
  financeFees,
  financePayouts,
  financePayout,
  financeTransfers,
  financeTransfer,
  financeReports,
  financeSettings,
  financeExpenses,
  financeImport,
  financeExpense,
  financeRecurring,
  financeSuppliers,
  financeEmployees,
  financePayroll,
  accountHealth,
  ebayHealth,
  customerService,
  ebayFeedback,
  amazonMessages,
  amazonFeedback,
  reviewRequests,
  users,
  accessReviews,
  buyerData,
  userDetail,
  connections,
  reminders,
  notes,
  auditLog,
  settings,
  notifications,
  notificationLink,
];

// Component gallery (T-0302): dev server only. Production builds drop the route and its chunk,
// unless built with VITE_UI_GALLERY=1, which only the Playwright ui-perf test build sets; never set
// it for a deployable build.
const gallery =
  import.meta.env.DEV || import.meta.env.VITE_UI_GALLERY === '1'
    ? [
        createRoute({
          getParentRoute: () => root,
          path: '/__ui',
          component: lazyRouteComponent(() => import('./routes/gallery.tsx'), 'GalleryPage'),
        }),
      ]
    : [];

// Auth screens (T-0303). Search params are validated so a link can carry only what it needs.
const signIn = lazyRouteComponent(() => import('./routes/auth/sign-in.tsx'), 'SignInPage');
const mfa = () => import('./routes/auth/mfa.tsx');
const password = () => import('./routes/auth/password.tsx');
const inviteFile = () => import('./routes/auth/invite.tsx');
const authRoute = <P extends string>(path: P, component: ReturnType<typeof lazyRouteComponent>) =>
  createRoute({ getParentRoute: () => root, path, component, staticData: { bare: true } });
const auth = [
  authRoute('/sign-in', signIn),
  authRoute('/sign-in/code', lazyRouteComponent(mfa, 'CodePage')),
  authRoute('/sign-in/recovery', lazyRouteComponent(mfa, 'RecoveryPage')),
  authRoute(
    '/sign-in/set-up-mfa',
    lazyRouteComponent(() => import('./routes/auth/set-up-mfa.tsx'), 'SetUpMfaPage'),
  ),
  authRoute('/forgot-password', lazyRouteComponent(password, 'ForgotPasswordPage')),
  authRoute(
    '/sign-in/password-change',
    lazyRouteComponent(() => import('./routes/auth/password-change.tsx'), 'PasswordChangePage'),
  ),
  authRoute('/workspaces', lazyRouteComponent(inviteFile, 'WorkspacesPage')),
  authRoute(
    '/sign-in/terms',
    lazyRouteComponent(() => import('./routes/auth/terms.tsx'), 'TermsPage'),
  ),
] as const;
const resetPassword = createRoute({
  getParentRoute: () => root,
  path: '/reset-password',
  validateSearch: (s: Record<string, unknown>): { token?: string } => {
    const token = str(s.token);
    return token ? { token } : {};
  },
  component: lazyRouteComponent(password, 'ResetPasswordPage'),
  staticData: { bare: true },
});
// The platform console (T-0313): its own frame, since a console session has no workspace (PLAT-1).
const platform = createRoute({
  getParentRoute: () => root,
  path: '/platform',
  validateSearch: (s: Record<string, unknown>): PlatformSearch => {
    const out: PlatformSearch = {};
    if (isSection(s.section)) out.section = s.section;
    // T-0326: the set-up path of one workspace is an address of its own, so Back and reload work.
    if (isSetup(s.setup)) out.setup = s.setup;
    if (isLaterStep(s.step)) out.step = s.step;
    return out;
  },
  component: lazyRouteComponent(() => import('./routes/platform/console.tsx'), 'PlatformPage'),
  staticData: { bare: true },
});
const invite = createRoute({
  getParentRoute: () => root,
  path: '/invite/$token',
  component: lazyRouteComponent(inviteFile, 'AcceptInvitePage'),
  staticData: { bare: true },
});

const routeTree = root.addChildren([
  home,
  orders,
  returns,
  orderDetail,
  shipping,
  shippingReconcile,
  shippingRules,
  shippingSettings,
  ...preview,
  ...mockups,
  ...gallery,
  ...auth,
  resetPassword,
  invite,
  platform,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultNotFoundComponent: NotFoundPage,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
  interface StaticDataRouteOption {
    /** Render without the app shell (auth screens). */
    bare?: boolean;
  }
}
