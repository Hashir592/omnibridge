import { cappedCount, HOME_ORDERS_MAX, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import type { homeRoutes } from '@omnibridge/contract';
import {
  AMAZON_HEALTH_METRICS,
  amazonBand,
  ApiError,
  inForecastView,
  londonDate,
  profitRange,
  type AmazonHealthThresholds,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AccessReviewRepository,
  AmazonHealthCardRow,
  AmazonHealthRepository,
  ChannelAccountRepository,
  ConnectionRepository,
  EbayStandardsCardRow,
  EbayStandardsRepository,
  ForecastRepository,
  OrderFilter,
  OrderReads,
  ProfitRepository,
  ReminderRepository,
  ShippingRepository,
  StockEngine,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';

/*
 * M20 Home (T-2002: HOME-1 to HOME-3, C1, ADR-115 10). Each count is asked of the repository that
 * serves the list it opens, with that list's filter, so a tile and its list agree. What the user
 * has no tab for is not read at all.
 */

export interface HomeOptions {
  orders: Pick<OrderReads, 'count' | 'latest' | 'filterVisible'>;
  shipping: Pick<ShippingRepository, 'deskCounts' | 'reconcile'>;
  profit: Pick<ProfitRepository, 'salesByDay'>;
  accounts: Pick<ChannelAccountRepository, 'list'>;
  connections: Pick<ConnectionRepository, 'list'>;
  amazonHealth: Pick<AmazonHealthRepository, 'cards' | 'thresholds'>;
  ebayStandards: Pick<EbayStandardsRepository, 'cards'>;
  forecast: Pick<ForecastRepository, 'list'>;
  stock: Pick<StockEngine, 'countStock'>;
  reminders: Pick<ReminderRepository, 'list'>;
  reviews: Pick<AccessReviewRepository, 'list'>;
  now?: () => Date;
}

type HomeBody = Extract<
  Awaited<ReturnType<Handlers<typeof homeRoutes>['getHome']>>,
  { status: 200 }
>['body'];
type Alert = HomeBody['alerts'][number];

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

const CHANNELS = ['amazon', 'ebay', 'website'] as const;
const PERIODS = ['today', 'last_7_days', 'last_30_days'] as const;
const SEVERITIES = ['critical', 'warning', 'info'] as const;
const REMINDERS_SHOWN = 5;
const UP_TO = TOTAL_COUNT_CAP + 1;

/** HLT-1, HLT-4: the worst of the account's own status, its rating and its metrics. */
function amazonSeverity(
  { health }: AmazonHealthCardRow,
  thresholds: AmazonHealthThresholds,
): 'critical' | 'warning' | undefined {
  if (health === undefined) return undefined;
  const bands: (string | null)[] = AMAZON_HEALTH_METRICS.map((m) =>
    amazonBand(m, health.metrics[m].value, thresholds),
  );
  bands.push(health.rating, health.status === 'deactivated' ? 'critical' : health.status);
  if (bands.includes('critical')) return 'critical';
  return bands.includes('at_risk') ? 'warning' : undefined;
}

/** HLT-2: Below Standard is red; amber is an account that would be at the next evaluation. */
function ebaySeverity(card: EbayStandardsCardRow): 'critical' | 'warning' | undefined {
  if (card.current?.level === 'below_standard') return 'critical';
  return card.projected?.level === 'below_standard' ? 'warning' : undefined;
}

/** Without options every call is off. */
export function homeHandlers(options?: HomeOptions): Handlers<typeof homeRoutes> {
  if (options === undefined) return { getHome: notFound, listHomeOrders: notFound };
  const o = options;
  const now = o.now ?? (() => new Date());

  const checkCompany = async (tenant: TenantContext, companyId: string | undefined) => {
    if (!(await o.orders.filterVisible(tenant, { companyId }))) await notFound();
  };
  const orders = (tenant: TenantContext, filter: OrderFilter) =>
    o.orders.count(tenant, filter, UP_TO);

  /** HOME-1, in one read: the 30 days hold the 7 and today, and an order is sold on one day. */
  const salesOf = async (
    tenant: TenantContext,
    companyId: string | undefined,
    today: string,
  ): Promise<HomeBody['sales']> => {
    const days = await o.profit.salesByDay(tenant, {
      companyId,
      range: profitRange('last_30_days', today),
    });
    return PERIODS.map((period) => {
      const { from } = profitRange(period, today);
      const sold = days.filter((d) => d.day >= from);
      return {
        period,
        orders: sold.reduce((n, d) => n + d.orders, 0),
        units: sold.reduce((n, d) => n + d.units, 0),
        gross_sales_pence: Number(sold.reduce((n, d) => n + d.grossSales, 0n)),
      };
    });
  };

  return {
    getHome: async ({ tenant, access, query }) => {
      const companyId = query.company_id;
      await checkCompany(tenant, companyId);
      const at = now();
      const today = londonDate(at);
      const admin = access.role === 'admin';
      const has = (tab: string) => admin || access.tabs === 'all' || access.tabs.includes(tab);
      const inCompany = (row: { companyId: string }) =>
        companyId === undefined || row.companyId === companyId;
      const accounts =
        has('orders') || has('account-health')
          ? (await o.accounts.list(tenant)).filter(inCompany)
          : [];

      const body: HomeBody = {
        as_of: at.toISOString(),
        today,
        orders_today: null,
        dispatch: null,
        sales: null,
        alerts: [],
        reminders: null,
        tasks: [],
      };
      const alert = (
        kind: Alert['kind'],
        severity: Alert['severity'],
        count: number,
        channelAccounts: Alert['channel_accounts'] = [],
      ) => {
        if (count === 0) return;
        body.alerts.push({
          kind,
          severity,
          count: cappedCount(count),
          channel_accounts: channelAccounts,
        });
      };
      const task = (kind: HomeBody['tasks'][number]['kind'], count: number) => {
        if (count > 0) body.tasks.push({ kind, count: cappedCount(count) });
      };
      const named = (ids: readonly string[]) =>
        accounts
          .filter((a) => ids.includes(a.id))
          .map((a) => ({ id: a.id, name: a.displayName }))
          .sort((a, b) => a.name.localeCompare(b.name));

      const readCounts = async () => {
        if (admin) {
          const lost = (await o.connections.list(tenant, at)).filter(
            (c) => c.status === 'needs_reauth' && inCompany(c),
          );
          alert(
            'authorisation_lost',
            'critical',
            lost.length,
            lost.map((c) => ({ id: c.id, name: c.displayName })),
          );
          const reviews = await o.reviews.list(tenant);
          task('access_review', reviews.filter((r) => r.completedAt === null).length);
        }
        if (has('orders')) {
          body.orders_today = [];
          for (const provider of CHANNELS) {
            const count = await orders(tenant, { companyId, provider, from: today, to: today });
            // A channel that is no longer connected still shows what it sold today.
            if (count > 0 || accounts.some((a) => a.provider === provider && !a.archived)) {
              body.orders_today.push({ provider, count: cappedCount(count) });
            }
          }
          alert('oversold', 'critical', await orders(tenant, { companyId, flag: 'oversold' }));
          alert(
            'tracking_not_confirmed',
            'critical',
            await orders(tenant, { companyId, flag: 'tracking_not_confirmed' }),
          );
          task(
            'address_shortened',
            await orders(tenant, {
              companyId,
              flag: 'address_shortened',
              status: 'awaiting_dispatch',
            }),
          );
        }
        if (has('shipping')) {
          const desk = await o.shipping.deskCounts(
            tenant,
            companyId === undefined ? {} : { companyId },
          );
          body.dispatch = {
            awaiting: cappedCount(desk.all),
            overdue: cappedCount(desk.overdue),
            today: cappedCount(desk.today),
            tomorrow: cappedCount(desk.tomorrow),
          };
          const { total } = await o.shipping.reconcile(tenant, { limit: 0, offset: 0 });
          task('labels_to_reconcile', total);
        }
        if (has('account-health')) {
          const thresholds = await o.amazonHealth.thresholds(tenant);
          const amazon = (await o.amazonHealth.cards(tenant, { companyId }, today)).flatMap((c) => {
            const severity = amazonSeverity(c, thresholds);
            return severity === undefined ? [] : [{ id: c.channelAccountId, severity }];
          });
          const ebay = (await o.ebayStandards.cards(tenant, { companyId })).flatMap((c) => {
            const severity = ebaySeverity(c);
            return severity === undefined ? [] : [{ id: c.channelAccountId, severity }];
          });
          for (const [kind, cards] of [
            ['amazon_health', amazon],
            ['ebay_health', ebay],
          ] as const) {
            alert(
              kind,
              cards.some((c) => c.severity === 'critical') ? 'critical' : 'warning',
              cards.length,
              named(cards.map((c) => c.id)),
            );
          }
        }
        if (has('forecasting')) {
          const low = (await o.forecast.list(tenant)).filter((r) =>
            inForecastView('now', r.urgency),
          );
          alert('low_stock', 'info', low.length);
        }
        if (has('stock-catalogue')) {
          alert(
            'ebay_stale',
            'info',
            await o.stock.countStock(tenant, { filter: 'ebay_stale' }, UP_TO),
          );
        }
        if (has('reminders')) {
          const due = await o.reminders.list(
            tenant,
            'open',
            { limit: REMINDERS_SHOWN, offset: 0 },
            today,
          );
          body.reminders = {
            count: cappedCount(due.total),
            items: due.items.map((r) => ({
              id: r.id,
              title: r.title,
              due_at: r.dueAt.toISOString(),
              overdue: r.dueAt < at,
            })),
          };
        }
      };
      // The sales take as long as all the rest, so they are read beside it.
      [body.sales] = await Promise.all([
        has('sales-profit') ? salesOf(tenant, companyId, today) : null,
        readCounts(),
      ]);
      body.alerts.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
      return { status: 200, body };
    },

    listHomeOrders: async ({ tenant, query }) => {
      await checkCompany(tenant, query.company_id);
      const today = londonDate(now());
      const filter = {
        companyId: query.company_id,
        provider: query.provider,
        from: today,
        to: today,
      };
      const items = await o.orders.latest(tenant, filter, HOME_ORDERS_MAX);
      return {
        status: 200,
        body: {
          items: items.map((r) => ({
            id: r.id,
            order_ref: r.orderRef,
            placed_at: r.placedAt.toISOString(),
            company_id: r.companyId,
            total_gross_pence: Number(r.grossPence),
            status: r.status,
          })),
          count: cappedCount(await orders(tenant, filter)),
        },
      };
    },
  };
}
