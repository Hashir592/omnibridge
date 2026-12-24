import { z } from 'zod';
import { defineRoute } from '../route.ts';
import { ProviderSchema } from './connections.ts';
import { CappedCountSchema, OrderStatusSchema } from './orders.ts';

/*
 * M20 Home (T-2002: HOME-1 to HOME-3, client changes C1, ADR-115 10).
 *
 * - A tile whose tab the user does not have is null, or not in its list: the server does not send
 *   it (HOME-2).
 * - Each count comes from the query of the list it opens, so the two always agree. The comment on
 *   each says which list, with which filters.
 * - No buyer detail anywhere here, not even a masked one (HOME-3).
 */

const At = z.iso.datetime();
const Day = z.iso.date();
const Pence = z.number().int();
const Count = z.number().int().min(0);

/** HOME-1's open alerts, each with the tab it needs and the list it opens. */
export const HomeAlertKindSchema = z
  .enum([
    /** Admins. The connections with status `needs_reauth`. */
    'authorisation_lost',
    /** Orders: `flag=oversold`. */
    'oversold',
    /** Orders: `flag=tracking_not_confirmed`. */
    'tracking_not_confirmed',
    /** Account health: the Amazon cards that are amber or red. */
    'amazon_health',
    /** Account health: the eBay cards that are amber or red. */
    'ebay_health',
    /** Forecasting: `view=now`. */
    'low_stock',
    /** Stock & Catalogue: the SKUs with an eBay listing whose data is over 6 hours old (EBAY-10). */
    'ebay_stale',
  ])
  .meta({ id: 'HomeAlertKind' });

export const HomeAlertSchema = z
  .object({
    kind: HomeAlertKindSchema,
    severity: z.enum(['critical', 'warning', 'info']),
    count: CappedCountSchema,
    /** For authorisation and health: the accounts, by name. Empty for the others. */
    channel_accounts: z.array(z.object({ id: z.uuid(), name: z.string() })),
  })
  .meta({ id: 'HomeAlert' });

export const HomeTaskKindSchema = z
  .enum([
    /** Admins: the access reviews that are still open (USR-9). */
    'access_review',
    /** Orders: `flag=address_shortened&status=awaiting_dispatch`. */
    'address_shortened',
    /** Shipping: the labels to check with the carrier (EVRI-6). */
    'labels_to_reconcile',
  ])
  .meta({ id: 'HomeTaskKind' });

export const HomeSchema = z
  .object({
    /** When the figures were read, and the London day that "today" is. */
    as_of: At,
    today: Day,
    /**
     * Orders tab. One row per provider the user has a channel account of. Opens Orders with that
     * provider, from and to today; cancelled orders count, as they are in that list.
     */
    orders_today: z
      .array(z.object({ provider: ProviderSchema, count: CappedCountSchema }))
      .nullable(),
    /** Shipping tab: the counts of the shipping desk. */
    dispatch: z
      .object({
        awaiting: CappedCountSchema,
        overdue: CappedCountSchema,
        today: CappedCountSchema,
        tomorrow: CappedCountSchema,
      })
      .nullable(),
    /** Sales & Profit tab: that page's own figures for the period. */
    sales: z
      .array(
        z.object({
          period: z.enum(['today', 'last_7_days', 'last_30_days']),
          orders: Count,
          units: Count,
          gross_sales_pence: Pence,
        }),
      )
      .nullable(),
    /** The most severe first. One with nothing to show is left out. */
    alerts: z.array(HomeAlertSchema),
    /** Reminders tab: the open ones due today or before; the first 5, the longest overdue first. */
    reminders: z
      .object({
        count: CappedCountSchema,
        items: z.array(
          z.object({ id: z.uuid(), title: z.string(), due_at: At, overdue: z.boolean() }),
        ),
      })
      .nullable(),
    /** One with nothing to do is left out. */
    tasks: z.array(z.object({ kind: HomeTaskKindSchema, count: CappedCountSchema })),
  })
  .meta({ id: 'Home' });

/** Every signed-in member has a Home; what is on it follows their tabs and companies. */
export const getHome = defineRoute({
  id: 'getHome',
  method: 'GET',
  path: '/home',
  summary: 'What needs action, and the figures of today',
  query: z.object({ company_id: z.uuid().optional() }),
  responses: { 200: HomeSchema },
  auth: 'session',
  tab: 'none',
  adminOnly: false,
  companyScoped: true,
});

/** Orders the quick view shows (HOME-3). */
export const HOME_ORDERS_MAX = 10;

/** HOME-3, C1: the latest orders of one channel today, newest first, without the buyer. */
export const listHomeOrders = defineRoute({
  id: 'listHomeOrders',
  method: 'GET',
  path: '/home/orders-today',
  summary: "One channel's latest orders today",
  query: z.object({ provider: ProviderSchema, company_id: z.uuid().optional() }),
  responses: {
    200: z.object({
      items: z
        .array(
          z
            .object({
              id: z.uuid(),
              order_ref: z.string(),
              placed_at: At,
              company_id: z.uuid(),
              total_gross_pence: Pence,
              status: OrderStatusSchema,
            })
            .meta({ id: 'HomeOrder' }),
        )
        .max(HOME_ORDERS_MAX),
      /** The same count as the tile's, for "View all N". */
      count: CappedCountSchema,
    }),
  },
  auth: 'session',
  tab: 'orders',
  adminOnly: false,
  companyScoped: true,
});

export const homeRoutes = [getHome, listHomeOrders] as const;
