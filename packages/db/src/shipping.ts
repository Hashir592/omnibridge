import { randomUUID } from 'node:crypto';
import {
  labelCostShares,
  nextOrderStatus,
  partialDispatchAllowed,
  type DeliveryLevel,
  type DeliveryService,
  type Notifier,
  type OrderStatus,
  type ShippingChannel,
  type ShippingRuleConditions,
  type ShippingRuleInput,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import {
  deliveryServiceOfRow,
  GROUP_FACTS,
  groupFactsOf,
  groupWarnings,
  sameBuyerJoin,
  type GroupFactsRow,
} from './group-facts.ts';
import type { OrderFlag, OrderRowGroup } from './order-reads.ts';
import type { NewOutboundWrite } from './outbound.ts';
import type { MainDb } from './schema.ts';
import type { StockEngine } from './stock.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';
import { trackingNotConfirmed } from './tracking-sql.ts';

/*
 * M12 labels in db-main (T-1201: SHIP-1, SHIP-3, EVRI-3, EVRI-6, SHP-5, SHP-7, SHP-9, AT-12, AT-26).
 *
 * A label is bought once per parcel. The web request locks the orders, checks them and writes the
 * shipment and its parcels, each with a client UID unique per carrier account, before any carrier
 * call; the worker only ever moves a parcel on from the state it finds (db-main 0062). At most one
 * live shipment per order, so two requests can never both buy for it. Nothing here holds a buyer
 * detail: label files live in pii-vault (invariant 11).
 *
 * Lock order (as everywhere): an account's group lock, then orders by id, then the rest.
 */

export const LABEL_FORMATS = [
  'THERMAL',
  'DEFAULT',
  'TWO_PER_PAGE',
  'LARGE_SINGLE',
  'LARGE_MULTI',
] as const;
export type LabelFormat = (typeof LABEL_FORMATS)[number];

export type LabelRefusal =
  | 'not_awaiting_dispatch'
  | 'already_labelled'
  | 'address_not_confirmed'
  | 'address_changed_after_label'
  | 'no_buyer_details'
  | 'carrier_needs_reauth'
  | 'unknown_service'
  | 'partial_not_allowed';

export interface ShippingSettings {
  autoDispatchOnLabel: boolean;
  labelFormat: LabelFormat;
  packagingAllowanceG: number;
  packingSlipEnabled: boolean;
  trackingHoldMinutes: number;
}

export const DEFAULT_SHIPPING_SETTINGS: ShippingSettings = {
  autoDispatchOnLabel: true,
  labelFormat: 'THERMAL',
  packagingAllowanceG: 150,
  packingSlipEnabled: false,
  trackingHoldMinutes: 30,
};

export interface CarrierAccountRow {
  id: string;
  provider: 'evri' | 'dpd';
  displayName: string;
  companyId: string;
  needsReauth: boolean;
  paused: boolean;
}

export interface ServiceCost {
  serviceCode: string;
  costPence: bigint;
  vatRateBp: number;
}

export interface LabelOrderInput {
  orderId: string;
  carrierAccountId: string;
  serviceCode: string;
  parcels: readonly { weightG: number }[];
  lineIds?: readonly string[];
  confirmShortened?: boolean;
}

/** Ports the request calls inside its transaction. */
export interface LabelPorts {
  /** Whether a carrier offers this service code (EVRI-6: a fixed list). */
  validService(provider: 'evri' | 'dpd', code: string): boolean;
  /** Queues the label job for a shipment (IDs only, invariant 7a), in the same transaction. */
  queue(ctx: TenantContext, shipment: { id: string; carrierAccountId: string }): Promise<void>;
}

export type ParcelState = 'pending' | 'requesting' | 'created' | 'invalid' | 'unknown' | 'voided';
export type ShipmentStatus = 'requested' | 'created' | 'failed' | 'voided';

export interface ParcelRow {
  id: string;
  parcelNo: number;
  clientUid: string;
  weightG: number;
  state: ParcelState;
  barcode: string | null;
  errorCode: string | null;
  errorFields: string[];
}

/** What the label job needs: IDs, references, weights, value; buyer details come from the vault. */
export interface ShipmentWork {
  id: string;
  companyId: string;
  carrierAccountId: string;
  /** The carrier account's own company (its notices go there, SHIP-1). */
  carrierCompanyId: string;
  provider: 'evri' | 'dpd';
  serviceCode: string;
  status: ShipmentStatus;
  labelFormat: LabelFormat;
  confirmShortened: boolean;
  /** The earliest order first; its reference is the delivery reference. */
  orders: {
    id: string;
    externalOrderId: string;
    piiRef: string | null;
    valuePence: bigint;
    itemDescription: string;
  }[];
  parcels: ParcelRow[];
}

export interface BatchItemView {
  orderId: string;
  orderRef: string;
  shipmentId: string | null;
  state: 'queued' | 'creating' | 'created' | 'failed' | 'refused';
  trackingNumber: string | null;
  refusal: LabelRefusal | null;
  error: { code: string; fields: string[] } | null;
}

export interface ShipmentView {
  id: string;
  carrierAccountId: string;
  provider: 'evri' | 'dpd';
  serviceCode: string;
  status: ShipmentStatus;
  trackingNumber: string | null;
  parcels: ParcelRow[];
  orders: { orderId: string; orderRef: string | null; costSharePence: bigint | null }[];
  costPence: bigint | null;
  vatRateBp: number | null;
  labelStored: boolean;
  labelFormat: LabelFormat;
  createdAt: Date;
  voidedAt: Date | null;
}

export interface ReconcileRow {
  parcelId: string;
  shipmentId: string;
  carrierAccountId: string;
  barcode: string | null;
  clientUid: string;
  reason: 'voided' | 'unknown';
  since: Date;
  orderRefs: string[];
}

/**
 * T-1202: what a label's dispatch and the tracking loop call, each in the caller's transaction
 * (bound), so the stock, the pushes, the expiry job and the notices commit with the status.
 */
export interface DispatchPorts {
  stock: Pick<StockEngine, 'lockFor' | 'dispatch' | 'reverseDispatch' | 'release'>;
  /** The outbound path (OutboundQueue.enqueue): the push and its job, held until `notBefore`. */
  tracking: {
    enqueue(ctx: TenantContext, input: NewOutboundWrite): Promise<{ id: string; created: boolean }>;
  };
  /** DEL-1: the buyer record's deletion date is worked out again (a job, IDs only). */
  piiExpiry(
    ctx: TenantContext,
    input: { orderId: string; reason: 'dispatch' | 'void' },
  ): Promise<void>;
  /** DEL-1: a void that ends an order the channel cancelled deletes its buyer record (ADR-097 4). */
  cancelPii(ctx: TenantContext, input: { orderId: string; piiSubject: string }): Promise<void>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
}

/** SHP-1: the desk's filters. Ship-by days are London days. */
export interface DeskFilter {
  companyId?: string;
  channelAccountId?: string;
  /** A provider that is not a sales channel lists nothing. */
  provider?: string;
  shipBy?: 'today' | 'overdue' | 'tomorrow';
  /** ORD-9: the members of one open same-buyer group. */
  groupId?: string;
}

/** SHP-1: one order awaiting dispatch. The buyer is masked by the caller from `piiRef`. */
export interface DeskRow {
  orderId: string;
  orderRef: string;
  provider: ShippingChannel;
  channelAccountId: string;
  companyId: string;
  placedAt: Date;
  shipBy: Date | null;
  /** ORD-9: the delivery service the buyer paid for; null when the channel did not say. */
  deliveryService: DeliveryService | null;
  itemCount: number;
  totalGrossPence: bigint;
  flags: OrderFlag[];
  /** Null when the buyer's record is gone. */
  piiRef: string | null;
  group: OrderRowGroup | null;
  /** SHP-9: the earlier order of the same buyer that already has its label. */
  sameBuyerDispatched: { id: string; orderRef: string } | null;
  /** SHP-2: SKU weights plus the packaging allowance; 0 when a line has no weight. */
  defaultWeightG: number;
  partialDispatch: boolean;
  /** ADR-096 (2): the lines still to label, in line order. */
  lines: DeskLine[];
}

export interface DeskLine {
  id: string;
  /** The Master SKU, else the channel's. */
  sku: string | null;
  title: string | null;
  quantity: number;
}

/** ADR-096 (3): the desk's size per ship-by pill, with its other filters. */
export interface DeskCounts {
  all: number;
  overdue: number;
  today: number;
  tomorrow: number;
}

/** TRK-3: one channel push of a tracking number. */
export interface TrackingPushView {
  id: string;
  orderId: string;
  channelAccountId: string;
  state: 'pending' | 'sent' | 'confirmed' | 'failed';
  trackingNumber: string;
  attempts: number;
  lastError: { code: string; at: Date } | null;
  nextAttemptAt: Date | null;
  confirmedAt: Date | null;
}

export interface ShippingRuleRow extends ShippingRuleInput {
  conditions: ShippingRuleConditions;
}

/** SHP-6: what a packing slip shows besides the buyer: the order and its items. */
export interface SlipOrder {
  orderId: string;
  orderRef: string;
  placedAt: Date;
  piiRef: string | null;
  lines: { sku: string; title: string; quantity: number }[];
}

/** C3.4: a Ship together member changed; nothing was bought. Names the order, never a buyer. */
export class ShipTogetherChanged extends Error {
  readonly orderRef: string;

  constructor(orderRef: string) {
    super('a ship together member changed');
    this.name = 'ShipTogetherChanged';
    this.orderRef = orderRef;
  }
}

/** The shipment cannot do that now (void a label still being bought, void twice). */
export class ShipmentRefused extends Error {
  readonly code: 'not_found' | 'conflict' | 'tracking_sent';

  constructor(code: 'not_found' | 'conflict' | 'tracking_sent') {
    super(`shipment refused: ${code}`);
    this.name = 'ShipmentRefused';
    this.code = code;
  }
}

interface LockedOrder {
  id: string;
  company_id: string;
  provider: ShippingChannel;
  channel_account_id: string;
  external_order_id: string;
  status: OrderStatus;
  raw_status: string;
  pii_ref: string | null;
  pii_deleted_at: Date | null;
  address_shortened: boolean;
  address_changed_after_label: boolean;
  order_group_id: string | null;
  placed_at: Date;
}

const ORDER_LOCK_COLUMNS = sql`id, company_id, provider, channel_account_id, external_order_id, status,
  raw_status, pii_ref, pii_deleted_at, address_shortened, address_changed_after_label,
  order_group_id, placed_at`;

const big = (v: string | number | bigint | null): bigint | null => (v === null ? null : BigInt(v));

/** TRK-2: the channel must confirm a push within this long after the label. */
const TRACKING_CONFIRM_MS = 4 * 3_600_000;
/** Dispatched or later: the goods have left. */
const SHIPPED_STATUSES: readonly OrderStatus[] = [
  'dispatched',
  'delivered',
  'partly_refunded',
  'refunded',
  'returned',
];
/**
 * F-M12-end-04: how long one delivery of the label job holds a parcel it is posting. Longer than
 * one Evri call can take; a worker that dies mid-call frees it after this.
 */
export const PARCEL_LEASE_MS = 2 * 60_000;
/** PRD 7.3: an order neither dispatched nor cancelled this long after placement is flagged. */
const NOT_DISPATCHED_MS = 30 * 86_400_000;

/** A live member of a shipment, with what dispatch and tracking need (IDs and states only). */
interface Member {
  orderId: string;
  companyId: string;
  channelAccountId: string;
  provider: ShippingChannel;
  orderRef: string;
  status: OrderStatus;
  stockMoves: boolean;
  addressChanged: boolean;
  overdueNoticed: boolean;
  lineIds: string[] | null;
  dispatchedAt: Date | null;
  /** The order's own dispatch date, whoever set it. */
  orderDispatchedAt: Date | null;
  /** F-M12-end-01: the channel itself reported it shipped. */
  channelShippedAt: Date | null;
  /** ADR-097 4: the channel cancelled it after OmniBridge dispatched it. */
  channelCancelledAt: Date | null;
  /** DEL-1: the buyer record to delete when it ends Cancelled; null once deleted or never held. */
  piiSubject: string | null;
  trackingWriteId: string | null;
  alerted: boolean;
}

interface MemberLine {
  id: string;
  externalLineId: string;
  listingId: string | null;
  quantity: number;
}

/**
 * T-1801 (TRK-1): Amazon's package reference for a shipment: positive and numeric, as
 * confirmShipment asks, unique within the order, and the same on every attempt of the push.
 */
const packageReference = (shipmentId: string) =>
  String(Number.parseInt(shipmentId.replaceAll('-', '').slice(0, 8), 16) + 1);

/**
 * TRK-1: the member's push on its own channel, IDs and numbers only (invariant 7a): eBay's
 * shipping fulfilment names its line items (SHP-8); the website's shipment call (ADR-088 5) has
 * none; Amazon's shipment confirmation (T-1801) names its order items and one package.
 */
function trackingPush(
  m: Pick<Member, 'provider' | 'orderRef'>,
  lines: readonly MemberLine[],
  shipment: {
    id: string;
    carrier: 'evri' | 'dpd';
    service: string;
    barcodes: readonly string[];
    shippedAt: Date;
  },
): { operation: string; payload: Record<string, unknown> } {
  if (m.provider === 'ebay') {
    return {
      operation: 'ebay.shipping_fulfilment',
      payload: {
        orderId: m.orderRef,
        lineItems: lines.map((l) => ({ lineItemId: l.externalLineId, quantity: l.quantity })),
        trackingNumber: shipment.barcodes[0],
        carrier: shipment.carrier,
        shippedAt: shipment.shippedAt.toISOString(),
      },
    };
  }
  if (m.provider === 'website') {
    return {
      operation: 'website.shipment',
      payload: {
        externalOrderId: m.orderRef,
        shipment: {
          carrier: shipment.carrier,
          service: shipment.service,
          trackingNumbers: [...shipment.barcodes],
          shippedAt: shipment.shippedAt.toISOString(),
        },
      },
    };
  }
  // AMZ-14: own labels get no Buy Shipping protection, so this push must arrive (the loop, 3.8).
  return {
    operation: 'amazon.shipment_confirmation',
    payload: {
      orderId: m.orderRef,
      packageReferenceId: packageReference(shipment.id),
      items: lines.map((l) => ({ orderItemId: l.externalLineId, quantity: l.quantity })),
      trackingNumber: shipment.barcodes[0],
      carrier: shipment.carrier,
      shippedAt: shipment.shippedAt.toISOString(),
    },
  };
}

interface PushRow {
  id: string;
  order_id: string;
  channel_account_id: string;
  state: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  tracking_number: string | null;
  attempts: string;
  last_error_code: string | null;
  updated_at: Date;
  next_attempt_at: Date | null;
  sent_at: Date | null;
}

const PUSH_COLUMNS = sql`w.id, so.order_id, w.channel_account_id, w.state, s.tracking_number,
  w.attempts, w.last_error_code, w.updated_at, w.next_attempt_at, w.sent_at`;

/** TRK-3: Pending (waiting or retrying), Sent (on its way), Confirmed (taken), Failed. */
function pushView(r: PushRow): TrackingPushView {
  const state =
    r.state === 'sent'
      ? 'confirmed'
      : r.state === 'sending'
        ? 'sent'
        : r.state === 'failed'
          ? 'failed'
          : 'pending';
  return {
    id: r.id,
    orderId: r.order_id,
    channelAccountId: r.channel_account_id,
    state,
    trackingNumber: r.tracking_number ?? '',
    attempts: Number(r.attempts),
    lastError:
      r.last_error_code === null || state === 'confirmed'
        ? null
        : { code: r.last_error_code, at: r.updated_at },
    nextAttemptAt: state === 'pending' ? r.next_attempt_at : null,
    confirmedAt: state === 'confirmed' ? r.sent_at : null,
  };
}

type DeskPills = Record<'overdue' | 'today' | 'tomorrow', RawBuilder<unknown>>;

/** The desk's orders with every filter but the ship-by pill, and the pills. */
function deskWhere(
  ctx: TenantContext,
  filter: DeskFilter,
  now: Date,
): { where: RawBuilder<unknown>[]; pills: DeskPills } {
  const where = [
    sql`o.workspace_id = ${ctx.workspaceId}::uuid`,
    sql`o.status = 'awaiting_dispatch'`,
    sql`NOT o.fba`,
    // AMZ-13, EBAY-11: the address and the account are gone, so no label is possible.
    sql`NOT EXISTS (SELECT 1 FROM app.account_deletions d
                     WHERE d.workspace_id = o.workspace_id
                       AND d.channel_account_id = o.channel_account_id)`,
  ];
  if (filter.companyId !== undefined) where.push(sql`o.company_id = ${filter.companyId}::uuid`);
  if (filter.channelAccountId !== undefined) {
    where.push(sql`o.channel_account_id = ${filter.channelAccountId}::uuid`);
  }
  if (filter.provider !== undefined) where.push(sql`o.provider = ${filter.provider}`);
  if (filter.groupId !== undefined) {
    where.push(sql`o.order_group_id = ${filter.groupId}::uuid
                   AND EXISTS (SELECT 1 FROM app.order_groups x
                                WHERE x.workspace_id = o.workspace_id
                                  AND x.id = ${filter.groupId}::uuid AND x.state = 'open')`);
  }
  const day = (offset: number) =>
    sql`((${now}::timestamptz AT TIME ZONE 'Europe/London')::date + ${offset}::int)`;
  const shipDay = sql`(o.ship_by AT TIME ZONE 'Europe/London')::date`;
  const pills = {
    overdue: sql`o.ship_by < ${now}`,
    today: sql`${shipDay} = ${day(0)}`,
    tomorrow: sql`${shipDay} = ${day(1)}`,
  };
  return { where, pills };
}

/** ADR-096 (3): every pill counted with the other filters, before the pill's own. */
async function countDesk(
  trx: Transaction<MainDb>,
  where: readonly RawBuilder<unknown>[],
  pills: DeskPills,
): Promise<DeskCounts> {
  const { rows: counted } = await sql<{
    all: string;
    overdue: string;
    today: string;
    tomorrow: string;
  }>`
    SELECT count(*) AS all,
           count(*) FILTER (WHERE ${pills.overdue}) AS overdue,
           count(*) FILTER (WHERE ${pills.today}) AS today,
           count(*) FILTER (WHERE ${pills.tomorrow}) AS tomorrow
      FROM app.orders o
     WHERE ${sql.join(where, sql` AND `)}
       AND EXISTS (SELECT 1 FROM app.order_lines l
                    WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id
                      AND l.removed_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                                       WHERE so.workspace_id = o.workspace_id
                                         AND so.order_id = o.id AND so.live
                                         AND l.id = ANY (so.line_ids)))
       AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                        WHERE so.workspace_id = o.workspace_id AND so.order_id = o.id
                          AND so.live AND so.line_ids IS NULL)`.execute(trx);
  const c = counted[0];
  return {
    all: Number(c?.all ?? 0),
    overdue: Number(c?.overdue ?? 0),
    today: Number(c?.today ?? 0),
    tomorrow: Number(c?.tomorrow ?? 0),
  };
}

export class ShippingRepository {
  readonly #db: Kysely<MainDb>;
  readonly #now: () => Date;

  readonly #dispatch: DispatchPorts | undefined;

  /** Without `dispatch` a label only reaches Label created (T-1201's tests); the apps pass it. */
  constructor(db: Kysely<MainDb>, options: { now?: () => Date; dispatch?: DispatchPorts } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
    this.#dispatch = options.dispatch;
  }

  // ---- The desk (SHP-1, SHP-2, SHP-8) ---------------------------------------------------------

  /** HOME-1: the desk's counts alone. */
  deskCounts(ctx: TenantContext, filter: DeskFilter): Promise<DeskCounts> {
    return withTenantTransaction(this.#db, ctx, (trx) => {
      const { where, pills } = deskWhere(ctx, filter, this.#now());
      return countDesk(trx, where, pills);
    });
  }

  /**
   * SHP-1: orders awaiting dispatch with lines still to label, by ship-by (earliest first, none
   * last), then placed. An order with a live whole-order label is not on the desk; one with some
   * lines labelled (SHP-8) is, with what is left. FBA orders are shipped by Amazon.
   */
  async desk(
    ctx: TenantContext,
    filter: DeskFilter,
    page: { limit: number; offset: number },
  ): Promise<{ rows: DeskRow[]; total: number; counts: DeskCounts }> {
    const now = this.#now();
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const settings = await this.#settingsIn(trx, ctx);
      const { where, pills } = deskWhere(ctx, filter, now);
      const counts = await countDesk(trx, where, pills);
      if (filter.shipBy !== undefined) where.push(pills[filter.shipBy]);
      const { rows } = await sql<
        GroupFactsRow & {
          id: string;
          external_order_id: string;
          provider: ShippingChannel;
          channel_account_id: string;
          company_id: string;
          placed_at: Date;
          ship_by: Date | null;
          delivery_service: string | null;
          delivery_level: DeliveryLevel | null;
          gross_pence: string;
          oversold: boolean;
          unmapped: boolean;
          address_shortened: boolean;
          address_changed_after_label: boolean;
          pii_ref: string | null;
          items: string;
          open_lines: string;
          weight_g: string | null;
          group_id: string | null;
          group_size: string | null;
          group_position: string | null;
          group_visible: string | null;
          same_buyer_id: string | null;
          same_buyer_ref: string | null;
          total: string;
        }
      >`
        WITH f AS (
          SELECT o.id, o.external_order_id, o.provider, o.channel_account_id, o.company_id,
                 o.placed_at, o.ship_by, o.delivery_service, o.delivery_level, o.gross_pence,
                 o.oversold, o.unmapped,
                 o.address_shortened, o.address_changed_after_label,
                 CASE WHEN o.pii_deleted_at IS NULL THEN o.pii_ref END AS pii_ref,
                 CASE WHEN g.state = 'open' THEN o.order_group_id END AS group_id,
                 sb.id AS same_buyer_id, sb.external_order_id AS same_buyer_ref,
                 ol.items, ol.lines AS open_lines, ol.weight_g
            FROM app.orders o
            LEFT JOIN app.order_groups g
              ON g.workspace_id = o.workspace_id AND g.id = o.order_group_id
            ${sameBuyerJoin(ctx, 'o')}
            CROSS JOIN LATERAL (
              -- The lines still to label, and their SKU weights (0 when any has none).
              SELECT count(*) AS lines, coalesce(sum(l.quantity), 0) AS items,
                     CASE WHEN bool_and(s.weight_g IS NOT NULL AND s.weight_g > 0)
                          THEN sum(s.weight_g * l.quantity) END AS weight_g
                FROM app.order_lines l
                LEFT JOIN app.listings li
                  ON li.workspace_id = l.workspace_id AND li.id = l.listing_id
                LEFT JOIN app.master_skus s
                  ON s.workspace_id = l.workspace_id
                 AND s.id = coalesce(l.master_sku_id, li.master_sku_id)
               WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id
                 AND l.removed_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                                  WHERE so.workspace_id = o.workspace_id AND so.order_id = o.id
                                    AND so.live AND l.id = ANY (so.line_ids))
            ) ol
           WHERE ${sql.join(where, sql` AND `)}
             AND ol.lines > 0
             AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                              WHERE so.workspace_id = o.workspace_id AND so.order_id = o.id
                                AND so.live AND so.line_ids IS NULL)
        )
        SELECT f.*, count(*) OVER () AS total,
               count(*) OVER (PARTITION BY f.group_id) AS group_visible,
               gs.size AS group_size, gs.position AS group_position, ${groupFactsOf('gs')}
          FROM f
          LEFT JOIN LATERAL (
            SELECT count(*) AS size,
                   count(*) FILTER (WHERE (m.placed_at, m.id) <= (f.placed_at, f.id)) AS position,
                   ${GROUP_FACTS}
              FROM app.orders m
             WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND m.order_group_id = f.group_id
          ) gs ON f.group_id IS NOT NULL
         ORDER BY f.ship_by ASC NULLS LAST, f.placed_at, f.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const lines = await this.#deskLines(
        trx,
        ctx,
        rows.map((r) => r.id),
      );
      return {
        total: Number(rows[0]?.total ?? 0),
        counts,
        rows: rows.map((r) => {
          const flags: OrderFlag[] = [];
          if (r.oversold) flags.push('oversold');
          if (r.unmapped) flags.push('unmapped');
          if (r.address_shortened) flags.push('address_shortened');
          if (r.address_changed_after_label) flags.push('address_changed_after_label');
          const weight = Number(r.weight_g ?? 0);
          const size = Number(r.group_size ?? 0);
          return {
            orderId: r.id,
            orderRef: r.external_order_id,
            provider: r.provider,
            channelAccountId: r.channel_account_id,
            companyId: r.company_id,
            placedAt: r.placed_at,
            shipBy: r.ship_by,
            deliveryService: deliveryServiceOfRow(r),
            itemCount: Number(r.items),
            totalGrossPence: BigInt(r.gross_pence),
            flags,
            piiRef: r.pii_ref,
            group:
              r.group_id === null || size < 2
                ? null
                : {
                    id: r.group_id,
                    size,
                    position: Number(r.group_position ?? 1),
                    hidden: Math.max(0, size - Number(r.group_visible ?? size)),
                    warnings: groupWarnings(r),
                    earliestShipBy: r.earliest_ship_by,
                  },
            sameBuyerDispatched:
              r.same_buyer_id === null
                ? null
                : { id: r.same_buyer_id, orderRef: r.same_buyer_ref ?? '' },
            defaultWeightG: weight > 0 ? weight + settings.packagingAllowanceG : 0,
            partialDispatch: partialDispatchAllowed(r.provider) && Number(r.open_lines) > 1,
            lines: lines.get(r.id) ?? [],
          };
        }),
      };
    });
  }

  /** ADR-096 (2): the lines still to label of the desk's page, by order, in line order. */
  async #deskLines(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    orderIds: readonly string[],
  ): Promise<Map<string, DeskLine[]>> {
    const out = new Map<string, DeskLine[]>();
    if (orderIds.length === 0) return out;
    const { rows } = await sql<{
      order_id: string;
      id: string;
      sku: string | null;
      title: string | null;
      quantity: string;
    }>`
      SELECT l.order_id, l.id, coalesce(s.sku, l.external_sku) AS sku, l.title, l.quantity
        FROM app.order_lines l
        LEFT JOIN app.listings li ON li.workspace_id = l.workspace_id AND li.id = l.listing_id
        LEFT JOIN app.master_skus s
          ON s.workspace_id = l.workspace_id AND s.id = coalesce(l.master_sku_id, li.master_sku_id)
       WHERE l.workspace_id = ${ctx.workspaceId}::uuid
         AND l.order_id = ANY (${sql.val([...orderIds])}::uuid[])
         AND l.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                          WHERE so.workspace_id = l.workspace_id AND so.order_id = l.order_id
                            AND so.live AND l.id = ANY (so.line_ids))
       ORDER BY l.order_id, l.line_no`.execute(trx);
    for (const r of rows) {
      const list = out.get(r.order_id) ?? [];
      list.push({ id: r.id, sku: r.sku, title: r.title, quantity: Number(r.quantity) });
      out.set(r.order_id, list);
    }
    return out;
  }

  // ---- Rules (SHP-3) --------------------------------------------------------------------------

  async rules(ctx: TenantContext): Promise<ShippingRuleRow[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        id: string;
        name: string;
        enabled: boolean;
        conditions: ShippingRuleConditions;
        carrier_account_id: string;
        service_code: string;
      }>`
        SELECT id, name, enabled, conditions, carrier_account_id, service_code
          FROM app.shipping_rules WHERE workspace_id = ${ctx.workspaceId}::uuid
         ORDER BY position`.execute(trx),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      conditions: r.conditions,
      carrierAccountId: r.carrier_account_id,
      serviceCode: r.service_code,
    }));
  }

  /** SHP-3: replaces the ordered list. Throws `not_found` for a carrier account not visible. */
  async putRules(
    ctx: TenantContext,
    rules: readonly (Omit<ShippingRuleRow, 'id'> & { id?: string })[],
  ): Promise<ShippingRuleRow[]> {
    const now = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      const carriers = await this.#carriers(
        trx,
        ctx,
        rules.map((r) => r.carrierAccountId),
      );
      if (rules.some((r) => !carriers.has(r.carrierAccountId))) {
        throw new ShipmentRefused('not_found');
      }
      await sql`DELETE FROM app.shipping_rules WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(
        trx,
      );
      const seen = new Set<string>();
      for (const [i, r] of rules.entries()) {
        // A repeated id in one list would collide: the repeat becomes a new rule.
        const id = r.id !== undefined && !seen.has(r.id) ? r.id : randomUUID();
        seen.add(id);
        await sql`
          INSERT INTO app.shipping_rules (workspace_id, id, position, name, enabled, conditions,
                                          carrier_account_id, service_code, updated_at)
          VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${i + 1}, ${r.name}, ${r.enabled},
                  ${JSON.stringify(r.conditions)}::jsonb, ${r.carrierAccountId}::uuid,
                  ${r.serviceCode}, ${now})`.execute(trx);
      }
    });
    return this.rules(ctx);
  }

  // ---- Tracking (TRK-1 to TRK-3, AT-13) -------------------------------------------------------

  /** TRK-3: an order's pushes, oldest first; undefined when the order is not visible. */
  async tracking(ctx: TenantContext, orderId: string): Promise<TrackingPushView[] | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: seen } = await sql`SELECT 1 FROM app.orders
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${orderId}::uuid`.execute(trx);
      if (seen.length === 0) return undefined;
      const { rows } = await sql<PushRow>`
        SELECT ${PUSH_COLUMNS}
          FROM app.shipment_orders so
          JOIN app.shipments s ON s.workspace_id = so.workspace_id AND s.id = so.shipment_id
          JOIN app.outbound_writes w
            ON w.workspace_id = so.workspace_id AND w.id = so.tracking_write_id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.order_id = ${orderId}::uuid
           AND w.state <> 'cancelled'
         ORDER BY w.created_at, w.id`.execute(trx);
      return rows.map(pushView);
    });
  }

  /**
   * TRK-2: an admin sends a dead-lettered push again: pending, its attempts from 0, its last
   * error kept until a send replaces it. The caller dispatches the job with `dispatchSeq`.
   */
  async resendTracking(
    ctx: TenantContext,
    pushId: string,
  ): Promise<
    | {
        id: string;
        orderId: string;
        channelAccountId: string;
        operation: string;
        dispatchSeq: number;
      }
    | 'not_failed'
    | 'not_live'
    | undefined
  > {
    const now = this.#now();
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      // Only a push of an order this user can see.
      const { rows: seen } = await sql<{ order_id: string; live: boolean }>`
        SELECT so.order_id, so.live FROM app.shipment_orders so
          JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid
           AND so.tracking_write_id = ${pushId}::uuid`.execute(trx);
      const member = seen[0];
      if (member === undefined) return undefined;
      // Voided, or its order cancelled: its tracking must never reach the channel.
      if (!member.live) return 'not_live';
      const { rows } = await sql<{
        dispatch_seq: string;
        channel_account_id: string;
        operation: string;
      }>`
        UPDATE app.outbound_writes
           SET state = 'pending', attempts = 0, next_attempt_at = NULL, claimed_at = NULL,
               paused_reason = NULL, dispatch_seq = dispatch_seq + 1, updated_at = ${now}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${pushId}::uuid
           AND state = 'failed'
        RETURNING dispatch_seq, channel_account_id, operation`.execute(trx);
      const r = rows[0];
      if (r === undefined) return 'not_failed';
      return {
        id: pushId,
        orderId: member.order_id,
        channelAccountId: r.channel_account_id,
        operation: r.operation,
        dispatchSeq: Number(r.dispatch_seq),
      };
    });
  }

  /**
   * TRK-2: told once an outbound write is settled. A tracking push the channel took resolves its
   * order's 4-hour alert once none of the order's alerted pushes is still unconfirmed. Idempotent;
   * any other write is ignored.
   */
  async trackingSettled(ctx: TenantContext, writeId: string): Promise<void> {
    const ports = this.#dispatch;
    if (ports === undefined) return;
    await withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows } = await sql<{ order_id: string; company_id: string; open: boolean }>`
        SELECT so.order_id, so.company_id,
               EXISTS (SELECT 1 FROM app.shipment_orders x
                         JOIN app.outbound_writes xw
                           ON xw.workspace_id = x.workspace_id AND xw.id = x.tracking_write_id
                        WHERE x.workspace_id = so.workspace_id AND x.order_id = so.order_id
                          AND x.live AND x.alerted_at IS NOT NULL AND xw.state <> 'sent') AS open
          FROM app.shipment_orders so
          JOIN app.outbound_writes w ON w.workspace_id = so.workspace_id AND w.id = so.tracking_write_id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.tracking_write_id = ${writeId}::uuid
           AND w.state = 'sent' AND so.alerted_at IS NOT NULL`.execute(trx);
      const r = rows[0];
      if (r === undefined || r.open) return;
      await ports.notifier.resolve(bound, 'tracking.unconfirmed', {
        kind: 'order',
        id: r.order_id,
      });
    });
  }

  /**
   * The watch, every ten minutes per workspace:
   * - TRK-2, AT-13: a live label's push the channel has not confirmed 4 hours after the label
   *   raises one critical alert on its order (the hold counts inside those 4 hours);
   * - PRD 7.3: an order neither dispatched nor cancelled 30 days after it was placed raises one
   *   warning, resolved once it is dispatched or cancelled.
   */
  async watch(
    ctx: TenantContext,
  ): Promise<{ unconfirmed: number; overdue: number; resolved: number }> {
    const ports = this.#dispatch;
    const now = this.#now();
    if (ports === undefined) return { unconfirmed: 0, overdue: 0, resolved: 0 };
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      // Rows a label or void holds now are skipped and met on the next run (never a deadlock).
      const { rows: late } = await sql<{ order_id: string; company_id: string }>`
        WITH due AS (
          SELECT so.shipment_id, so.order_id FROM app.shipment_orders so
            JOIN app.shipments s ON s.workspace_id = so.workspace_id AND s.id = so.shipment_id
            JOIN app.outbound_writes w
              ON w.workspace_id = so.workspace_id AND w.id = so.tracking_write_id
           WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.live
             AND so.alerted_at IS NULL AND so.tracking_write_id IS NOT NULL
             AND s.labelled_at < ${new Date(now.getTime() - TRACKING_CONFIRM_MS)}
             AND w.state <> 'sent'
           ORDER BY so.order_id
           LIMIT 1000
             FOR UPDATE OF so SKIP LOCKED)
        UPDATE app.shipment_orders so SET alerted_at = ${now}
          FROM due
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid
           AND so.shipment_id = due.shipment_id AND so.order_id = due.order_id
        RETURNING so.order_id, so.company_id`.execute(trx);
      for (const o of new Map(late.map((r) => [r.order_id, r])).values()) {
        await ports.notifier.raise(bound, {
          type: 'tracking.unconfirmed',
          record: { kind: 'order', id: o.order_id },
          signal: 'derived',
          companyId: o.company_id,
        });
      }
      const { rows: overdue } = await sql<{ id: string; company_id: string }>`
        UPDATE app.orders SET overdue_noticed_at = ${now}
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND id IN (SELECT id FROM app.orders
                       WHERE workspace_id = ${ctx.workspaceId}::uuid
                         AND status IN ('pending_payment', 'awaiting_dispatch', 'label_created')
                         AND overdue_noticed_at IS NULL
                         -- PRD 7.3: the orders a deleted account leaves raise nothing.
                         AND NOT EXISTS (SELECT 1 FROM app.account_deletions d
                                          WHERE d.workspace_id = orders.workspace_id
                                            AND d.channel_account_id = orders.channel_account_id)
                         AND placed_at < ${new Date(now.getTime() - NOT_DISPATCHED_MS)}
                       ORDER BY id LIMIT 1000
                         FOR UPDATE SKIP LOCKED)
        RETURNING id, company_id`.execute(trx);
      for (const o of overdue) {
        await ports.notifier.raise(bound, {
          type: 'orders.not_dispatched',
          record: { kind: 'order', id: o.id },
          signal: 'derived',
          companyId: o.company_id,
        });
      }
      // Dispatched or cancelled since (by a channel, or a label made outside the desk).
      const { rows: done } = await sql<{ id: string }>`
        UPDATE app.orders SET overdue_noticed_at = NULL
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND id IN (SELECT id FROM app.orders
                       WHERE workspace_id = ${ctx.workspaceId}::uuid
                         AND overdue_noticed_at IS NOT NULL
                         AND status NOT IN ('pending_payment', 'awaiting_dispatch', 'label_created')
                       ORDER BY id LIMIT 1000
                         FOR UPDATE SKIP LOCKED)
        RETURNING id`.execute(trx);
      for (const o of done) {
        await ports.notifier.resolve(bound, 'orders.not_dispatched', { kind: 'order', id: o.id });
      }
      return { unconfirmed: late.length, overdue: overdue.length, resolved: done.length };
    });
  }

  /** ORD-1: the order's flags, the two of M12 included; [] when not visible. */
  async orderFlags(ctx: TenantContext, orderId: string): Promise<OrderFlag[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        oversold: boolean;
        unmapped: boolean;
        address_shortened: boolean;
        fba: boolean;
        address_changed_after_label: boolean;
        tracking_not_confirmed: boolean;
      }>`
        SELECT o.oversold, o.unmapped, o.address_shortened, o.fba, o.address_changed_after_label,
               ${trackingNotConfirmed(sql`o`)} AS tracking_not_confirmed
          FROM app.orders o
         WHERE o.workspace_id = ${ctx.workspaceId}::uuid AND o.id = ${orderId}::uuid`.execute(trx),
    );
    const r = rows[0];
    if (r === undefined) return [];
    const flags: OrderFlag[] = [];
    if (r.oversold) flags.push('oversold');
    if (r.unmapped) flags.push('unmapped');
    if (r.address_shortened) flags.push('address_shortened');
    if (r.tracking_not_confirmed) flags.push('tracking_not_confirmed');
    if (r.fba) flags.push('fba');
    if (r.address_changed_after_label) flags.push('address_changed_after_label');
    return flags;
  }

  // ---- Packing slips (SHP-6) ------------------------------------------------------------------

  /** SHP-6: the orders and items a slip shows, in the order asked; only those visible. */
  async slipOrders(ctx: TenantContext, orderIds: readonly string[]): Promise<SlipOrder[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        id: string;
        external_order_id: string;
        placed_at: Date;
        pii_ref: string | null;
        lines: { sku: string | null; title: string | null; quantity: number }[] | null;
      }>`
        SELECT o.id, o.external_order_id, o.placed_at,
               CASE WHEN o.pii_deleted_at IS NULL
                     AND NOT EXISTS (SELECT 1 FROM app.pii_tombstones t
                                      WHERE t.workspace_id = o.workspace_id AND t.pii_ref = o.pii_ref)
                    THEN o.pii_ref END AS pii_ref,
               (SELECT json_agg(json_build_object('sku', coalesce(s.sku, l.external_sku),
                                                  'title', l.title, 'quantity', l.quantity)
                                ORDER BY l.line_no)
                  FROM app.order_lines l
                  LEFT JOIN app.master_skus s
                    ON s.workspace_id = l.workspace_id AND s.id = l.master_sku_id
                 WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id
                   AND l.removed_at IS NULL) AS lines
          FROM app.orders o
         WHERE o.workspace_id = ${ctx.workspaceId}::uuid
           AND o.id = ANY (${sql.val([...orderIds])}::uuid[])`.execute(trx);
      const byId = new Map(rows.map((r) => [r.id, r]));
      return orderIds.flatMap((id) => {
        const r = byId.get(id);
        if (r === undefined) return [];
        return [
          {
            orderId: r.id,
            orderRef: r.external_order_id,
            placedAt: r.placed_at,
            piiRef: r.pii_ref,
            lines: (r.lines ?? []).map((l) => ({
              sku: l.sku ?? '',
              title: l.title ?? '',
              quantity: l.quantity,
            })),
          },
        ];
      });
    });
  }

  // ---- Settings, carriers and costs ---------------------------------------------------------

  async settings(ctx: TenantContext): Promise<ShippingSettings> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        auto_dispatch_on_label: boolean;
        label_format: LabelFormat;
        packaging_allowance_g: string;
        packing_slip_enabled: boolean;
        tracking_hold_minutes: string;
      }>`SELECT auto_dispatch_on_label, label_format, packaging_allowance_g, packing_slip_enabled,
                tracking_hold_minutes
           FROM app.shipping_settings WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx),
    );
    const r = rows[0];
    if (r === undefined) return DEFAULT_SHIPPING_SETTINGS;
    return {
      autoDispatchOnLabel: r.auto_dispatch_on_label,
      labelFormat: r.label_format,
      packagingAllowanceG: Number(r.packaging_allowance_g),
      packingSlipEnabled: r.packing_slip_enabled,
      trackingHoldMinutes: Number(r.tracking_hold_minutes),
    };
  }

  async putSettings(ctx: TenantContext, s: ShippingSettings): Promise<ShippingSettings> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.shipping_settings (workspace_id, auto_dispatch_on_label, label_format,
                                             packaging_allowance_g, packing_slip_enabled,
                                             tracking_hold_minutes, updated_at)
          VALUES (${ctx.workspaceId}::uuid, ${s.autoDispatchOnLabel}, ${s.labelFormat},
                  ${s.packagingAllowanceG}, ${s.packingSlipEnabled}, ${s.trackingHoldMinutes},
                  ${this.#now()})
          ON CONFLICT (workspace_id) DO UPDATE
             SET auto_dispatch_on_label = EXCLUDED.auto_dispatch_on_label,
                 label_format = EXCLUDED.label_format,
                 packaging_allowance_g = EXCLUDED.packaging_allowance_g,
                 packing_slip_enabled = EXCLUDED.packing_slip_enabled,
                 tracking_hold_minutes = EXCLUDED.tracking_hold_minutes,
                 updated_at = EXCLUDED.updated_at`.execute(trx),
    );
    return this.settings(ctx);
  }

  /** SHIP-1: every carrier account of the workspace, whatever company owns it; never archived. */
  async carrierAccounts(ctx: TenantContext): Promise<CarrierAccountRow[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        id: string;
        provider: 'evri' | 'dpd';
        display_name: string;
        company_id: string;
        needs_reauth_at: Date | null;
        paused: boolean;
      }>`
        SELECT a.id, a.provider, a.display_name, a.company_id, a.needs_reauth_at,
               (a.paused_at IS NOT NULL) AS paused
          FROM app.channel_accounts a
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.provider IN ('evri', 'dpd')
           AND a.archived_at IS NULL
         ORDER BY a.display_name, a.id`.execute(trx),
    );
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      displayName: r.display_name,
      companyId: r.company_id,
      needsReauth: r.needs_reauth_at !== null,
      paused: r.paused,
    }));
  }

  async costs(ctx: TenantContext, carrierAccountId: string): Promise<ServiceCost[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ service_code: string; cost_pence: string; vat_rate_bp: string }>`
        SELECT service_code, cost_pence, vat_rate_bp FROM app.carrier_service_costs
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${carrierAccountId}::uuid
         ORDER BY service_code`.execute(trx),
    );
    return rows.map((r) => ({
      serviceCode: r.service_code,
      costPence: BigInt(r.cost_pence),
      vatRateBp: Number(r.vat_rate_bp),
    }));
  }

  /** SHP-7: replaces the table. A shipment keeps the figures it was made with. */
  async putCosts(
    ctx: TenantContext,
    carrierAccountId: string,
    costs: readonly ServiceCost[],
  ): Promise<ServiceCost[]> {
    const now = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`DELETE FROM app.carrier_service_costs
                 WHERE workspace_id = ${ctx.workspaceId}::uuid
                   AND channel_account_id = ${carrierAccountId}::uuid`.execute(trx);
      for (const c of costs) {
        await sql`INSERT INTO app.carrier_service_costs
                    (workspace_id, channel_account_id, service_code, cost_pence, vat_rate_bp, updated_at)
                  VALUES (${ctx.workspaceId}::uuid, ${carrierAccountId}::uuid, ${c.serviceCode},
                          ${c.costPence.toString()}::bigint, ${c.vatRateBp}, ${now})`.execute(trx);
      }
    });
    return this.costs(ctx, carrierAccountId);
  }

  // ---- Label requests (web, one transaction) --------------------------------------------------

  /**
   * SHP-2: labels for up to 200 orders. Each order is locked and checked; a refused one buys
   * nothing and the rest go ahead. Every shipment and its parcels are written before the label
   * job is queued, in this transaction. Throws `not_found` when an order is not visible.
   */
  async requestLabels(
    ctx: TenantContext,
    input: { userId: string | null; orders: readonly LabelOrderInput[] },
    ports: LabelPorts,
  ): Promise<{ batchId: string }> {
    const now = this.#now();
    const batchId = randomUUID();
    // Bound, so the label job is queued in this same transaction (invariant 7a: IDs only).
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const ids = [...new Set(input.orders.map((o) => o.orderId))].sort();
      const locked = await this.#lockOrders(trx, ctx, ids);
      if (locked.size !== ids.length) throw new ShipmentRefused('not_found');
      const carriers = await this.#carriers(
        trx,
        ctx,
        input.orders.map((o) => o.carrierAccountId),
      );
      await sql`INSERT INTO app.label_batches (workspace_id, id, created_by, created_at)
                VALUES (${ctx.workspaceId}::uuid, ${batchId}::uuid, ${input.userId}::uuid, ${now})`.execute(
        trx,
      );
      for (const [i, req] of input.orders.entries()) {
        const order = locked.get(req.orderId);
        if (order === undefined) throw new ShipmentRefused('not_found');
        // SHP-8: some lines now (where the channel allows it), or the whole order.
        const live = await this.#liveLines(trx, ctx, order.id);
        let partial: string[] | null = null;
        const own = await this.#orderLineIds(trx, ctx, order.id);
        if (req.lineIds !== undefined) {
          const asked = [...new Set(req.lineIds)].sort();
          if (asked.some((id) => !own.includes(id))) throw new ShipmentRefused('not_found');
          partial = asked.length < own.length ? asked : null;
        } else if (live.whole === null && live.lines.size > 0) {
          // Some lines already went on a label: a request for the order takes the rest.
          const open = own.filter((id) => !live.lines.has(id)).sort();
          partial = open.length > 0 ? open : null;
        }
        const clash =
          live.whole ??
          (partial === null
            ? ([...live.lines.values()][0] ?? null)
            : (partial.map((id) => live.lines.get(id)).find((x) => x !== undefined) ?? null));
        const carrier = carriers.get(req.carrierAccountId);
        const refusal: LabelRefusal | null =
          clash !== null
            ? 'already_labelled'
            : order.status !== 'awaiting_dispatch'
              ? 'not_awaiting_dispatch'
              : order.address_changed_after_label
                ? 'address_changed_after_label'
                : order.pii_ref === null || order.pii_deleted_at !== null
                  ? 'no_buyer_details'
                  : carrier === undefined || carrier.needsReauth
                    ? 'carrier_needs_reauth'
                    : !ports.validService(carrier.provider, req.serviceCode)
                      ? 'unknown_service'
                      : partial !== null && !partialDispatchAllowed(order.provider)
                        ? 'partial_not_allowed'
                        : order.address_shortened && req.confirmShortened !== true
                          ? 'address_not_confirmed'
                          : null;
        let shipmentId: string | null = clash;
        if (refusal === null && carrier !== undefined) {
          shipmentId = await this.#createShipment(trx, ctx, {
            members: [order],
            lineIds: partial,
            carrier,
            serviceCode: req.serviceCode,
            parcels: req.parcels,
            confirmShortened: req.confirmShortened === true,
            idempotencyBase:
              partial === null ? `order:${order.id}` : `order:${order.id}:${partial.join(',')}`,
            groupId: null,
            userId: input.userId,
          });
          await ports.queue(bound, { id: shipmentId, carrierAccountId: carrier.id });
        }
        await sql`INSERT INTO app.label_batch_items
                    (workspace_id, batch_id, position, order_id, company_id, shipment_id, refusal)
                  VALUES (${ctx.workspaceId}::uuid, ${batchId}::uuid, ${i + 1}, ${order.id}::uuid,
                          ${order.company_id}::uuid, ${shipmentId}::uuid, ${refusal})`.execute(trx);
      }
      return { batchId };
    });
  }

  /**
   * SHP-9, C3.4: one label for the ticked members of a same-buyer group. The account's group lock,
   * then the members in id order; each is re-checked (still Awaiting dispatch, same open group, no
   * live label). Any change refuses the whole request and names the order. The key is the group
   * and the sorted members, so a repeat returns the first batch.
   */
  async requestShipTogether(
    ctx: TenantContext,
    input: {
      userId: string | null;
      groupId: string;
      orderIds: readonly string[];
      carrierAccountId: string;
      serviceCode: string;
      parcels: readonly { weightG: number }[];
      confirmShortened?: boolean;
    },
    ports: LabelPorts,
  ): Promise<{ batchId: string }> {
    const now = this.#now();
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows: where } = await sql<{ channel_account_id: string }>`
        SELECT channel_account_id FROM app.order_groups
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${input.groupId}::uuid`.execute(
        trx,
      );
      const account = where[0]?.channel_account_id;
      if (account === undefined) throw new ShipmentRefused('not_found');
      // The same lock as every change to the account's groups (OrderReads), so a recompute
      // cannot move a member while this request checks it.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`order-groups:${account}`}, 0))`.execute(
        trx,
      );
      const ids = [...new Set(input.orderIds)].sort();
      const key = `group:${input.groupId}:${ids.join(',')}`;
      const repeat = await this.#repeatBatch(trx, ctx, key);
      if (repeat !== null) return { batchId: repeat };
      const locked = await this.#lockOrders(trx, ctx, ids);
      if (locked.size !== ids.length) throw new ShipmentRefused('not_found');
      const { rows: group } = await sql<{ state: string }>`
        SELECT state FROM app.order_groups
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${input.groupId}::uuid
         FOR UPDATE`.execute(trx);
      const members = [...locked.values()].sort(
        (a, b) => a.placed_at.getTime() - b.placed_at.getTime() || (a.id < b.id ? -1 : 1),
      );
      for (const m of members) {
        const changed =
          group[0]?.state !== 'open' ||
          m.order_group_id !== input.groupId ||
          m.status !== 'awaiting_dispatch' ||
          m.address_changed_after_label ||
          m.pii_ref === null ||
          m.pii_deleted_at !== null ||
          (await this.#liveShipment(trx, ctx, m.id)) !== null;
        if (changed) throw new ShipTogetherChanged(m.external_order_id);
      }
      const carrier = (await this.#carriers(trx, ctx, [input.carrierAccountId])).get(
        input.carrierAccountId,
      );
      const batchId = randomUUID();
      await sql`INSERT INTO app.label_batches (workspace_id, id, created_by, created_at)
                VALUES (${ctx.workspaceId}::uuid, ${batchId}::uuid, ${input.userId}::uuid, ${now})`.execute(
        trx,
      );
      const refusal: LabelRefusal | null =
        carrier === undefined || carrier.needsReauth
          ? 'carrier_needs_reauth'
          : !ports.validService(carrier.provider, input.serviceCode)
            ? 'unknown_service'
            : members.some((m) => m.address_shortened) && input.confirmShortened !== true
              ? 'address_not_confirmed'
              : null;
      let shipmentId: string | null = null;
      if (refusal === null && carrier !== undefined) {
        shipmentId = await this.#createShipment(trx, ctx, {
          members,
          lineIds: null,
          carrier,
          serviceCode: input.serviceCode,
          parcels: input.parcels,
          confirmShortened: input.confirmShortened === true,
          idempotencyBase: key,
          groupId: input.groupId,
          userId: input.userId,
        });
        await ports.queue(bound, { id: shipmentId, carrierAccountId: carrier.id });
      }
      for (const [i, m] of members.entries()) {
        await sql`INSERT INTO app.label_batch_items
                    (workspace_id, batch_id, position, order_id, company_id, shipment_id, refusal)
                  VALUES (${ctx.workspaceId}::uuid, ${batchId}::uuid, ${i + 1}, ${m.id}::uuid,
                          ${m.company_id}::uuid, ${shipmentId}::uuid, ${refusal})`.execute(trx);
      }
      return { batchId };
    });
  }

  async batch(ctx: TenantContext, batchId: string): Promise<BatchItemView[] | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: head } = await sql`SELECT 1 FROM app.label_batches
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${batchId}::uuid`.execute(trx);
      if (head.length === 0) return undefined;
      const { rows } = await sql<{
        order_id: string;
        external_order_id: string;
        shipment_id: string | null;
        refusal: LabelRefusal | null;
        status: ShipmentStatus | null;
        tracking_number: string | null;
        requesting: boolean;
        error_code: string | null;
        error_fields: string[] | null;
      }>`
        SELECT i.order_id, o.external_order_id, i.shipment_id, i.refusal, s.status,
               s.tracking_number,
               EXISTS (SELECT 1 FROM app.parcels p WHERE p.workspace_id = i.workspace_id
                         AND p.shipment_id = i.shipment_id AND p.state <> 'pending') AS requesting,
               f.error_code, f.error_fields
          FROM app.label_batch_items i
          JOIN app.orders o ON o.workspace_id = i.workspace_id AND o.id = i.order_id
          LEFT JOIN app.shipments s ON s.workspace_id = i.workspace_id AND s.id = i.shipment_id
          LEFT JOIN LATERAL (
            SELECT p.error_code, p.error_fields FROM app.parcels p
             WHERE p.workspace_id = i.workspace_id AND p.shipment_id = i.shipment_id
               AND p.state IN ('invalid', 'unknown')
             ORDER BY p.parcel_no LIMIT 1) f ON true
         WHERE i.workspace_id = ${ctx.workspaceId}::uuid AND i.batch_id = ${batchId}::uuid
         ORDER BY i.position`.execute(trx);
      return rows.map((r): BatchItemView => {
        const state: BatchItemView['state'] =
          r.refusal !== null
            ? 'refused'
            : r.status === 'created'
              ? 'created'
              : r.status === 'failed' || r.status === 'voided'
                ? 'failed'
                : r.requesting
                  ? 'creating'
                  : 'queued';
        return {
          orderId: r.order_id,
          orderRef: r.external_order_id,
          shipmentId: r.shipment_id,
          state,
          trackingNumber: r.tracking_number,
          refusal: r.refusal,
          error:
            r.status === 'voided'
              ? { code: 'label.voided', fields: [] }
              : state === 'failed' && r.error_code !== null
                ? { code: r.error_code, fields: r.error_fields ?? [] }
                : null,
        };
      });
    });
  }

  async shipment(ctx: TenantContext, shipmentId: string): Promise<ShipmentView | undefined> {
    return withTenantTransaction(this.#db, ctx, (trx) => this.#view(trx, ctx, shipmentId));
  }

  /** The shipments' label states, for a print request (all must be stored). */
  async printable(
    ctx: TenantContext,
    shipmentIds: readonly string[],
  ): Promise<{ id: string; labelStored: boolean; status: ShipmentStatus; companyId: string }[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string; label_stored: boolean; status: ShipmentStatus; company_id: string }>`
        SELECT id, label_stored, status, company_id FROM app.shipments
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND id = ANY (${sql.val([...shipmentIds])}::uuid[])`.execute(trx),
    );
    return rows.map((r) => ({
      id: r.id,
      labelStored: r.label_stored,
      status: r.status,
      companyId: r.company_id,
    }));
  }

  // ---- The label job (worker, short transactions) ---------------------------------------------

  async work(ctx: TenantContext, shipmentId: string): Promise<ShipmentWork | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        id: string;
        company_id: string;
        carrier_account_id: string;
        provider: 'evri' | 'dpd';
        service_code: string;
        status: ShipmentStatus;
        label_format: LabelFormat;
        confirm_shortened: boolean;
        carrier_company_id: string;
      }>`SELECT s.id, s.company_id, s.carrier_account_id, s.provider, s.service_code, s.status,
                s.label_format, s.confirm_shortened, a.company_id AS carrier_company_id
           FROM app.shipments s
           JOIN app.channel_accounts a ON a.workspace_id = s.workspace_id
                                      AND a.id = s.carrier_account_id
          WHERE s.workspace_id = ${ctx.workspaceId}::uuid AND s.id = ${shipmentId}::uuid`.execute(
        trx,
      );
      const s = rows[0];
      if (s === undefined) return undefined;
      const { rows: orders } = await sql<{
        id: string;
        external_order_id: string;
        pii_ref: string | null;
        value: string;
        description: string | null;
      }>`
        SELECT o.id, o.external_order_id, o.pii_ref,
               greatest(o.goods_pence - o.discount_pence, 0)::text AS value,
               (SELECT string_agg(coalesce(l.title, l.external_sku, 'Item'), ', '
                                  ORDER BY l.line_no)
                  FROM app.order_lines l
                 WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id
                   AND l.removed_at IS NULL) AS description
          FROM app.shipment_orders so
          JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.shipment_id = ${shipmentId}::uuid
         ORDER BY so.position`.execute(trx);
      return {
        id: s.id,
        companyId: s.company_id,
        carrierAccountId: s.carrier_account_id,
        carrierCompanyId: s.carrier_company_id,
        provider: s.provider,
        serviceCode: s.service_code,
        status: s.status,
        labelFormat: s.label_format,
        confirmShortened: s.confirm_shortened,
        orders: orders.map((o) => ({
          id: o.id,
          externalOrderId: o.external_order_id,
          piiRef: o.pii_ref,
          valuePence: BigInt(o.value),
          itemDescription: (o.description ?? 'Goods').slice(0, 100),
        })),
        parcels: await this.#parcels(trx, ctx, shipmentId),
      };
    });
  }

  /**
   * Marks a parcel as sent before the carrier call. Returns its state before: `requesting` means
   * an earlier attempt sent it and its answer was never stored; the carrier's duplicate check
   * then decides, and the parcel is never bought twice.
   */
  async parcelSending(
    ctx: TenantContext,
    parcelId: string,
  ): Promise<ParcelState | 'busy' | undefined> {
    const now = this.#now();
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ state: ParcelState; in_flight_until: Date | null }>`
        SELECT state, in_flight_until FROM app.parcels
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${parcelId}::uuid FOR UPDATE`.execute(
        trx,
      );
      const before = rows[0]?.state;
      if (before !== 'pending' && before !== 'requesting') return before;
      // F-M12-end-04: another delivery of this job is posting it right now; leave it alone.
      const lease = rows[0]?.in_flight_until ?? null;
      if (lease !== null && lease > now) return 'busy';
      await sql`UPDATE app.parcels
                   SET state = 'requesting', in_flight_until = ${new Date(now.getTime() + PARCEL_LEASE_MS)},
                       updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${parcelId}::uuid`.execute(
        trx,
      );
      return before;
    });
  }

  /**
   * An attempt that ended without an answer (a timeout, a 5xx) gives up its lease, so the job's
   * retry may post again and meet Evri's duplicate check (EVRI-3). The parcel stays `requesting`.
   */
  async parcelReleased(ctx: TenantContext, parcelId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.parcels SET in_flight_until = NULL, updated_at = ${this.#now()}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${parcelId}::uuid
             AND state = 'requesting'`.execute(trx),
    );
  }

  /** Stores the carrier's answer for a parcel that was sent; any other state is left alone. */
  async parcelAnswered(
    ctx: TenantContext,
    parcelId: string,
    answer:
      | { state: 'created'; barcode: string }
      | { state: 'invalid'; errors: readonly { code: string; fields: readonly string[] }[] }
      | { state: 'unknown' },
  ): Promise<void> {
    const now = this.#now();
    const first = answer.state === 'invalid' ? answer.errors[0] : undefined;
    const code =
      answer.state === 'invalid'
        ? (first?.code ?? 'carrier.invalid')
        : answer.state === 'unknown'
          ? 'evri.duplicate_client_uid'
          : null;
    const fields = answer.state === 'invalid' ? answer.errors.flatMap((e) => e.fields) : [];
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.parcels
             SET state = ${answer.state},
                 in_flight_until = NULL,
                 barcode = ${answer.state === 'created' ? answer.barcode : null},
                 error_code = ${code},
                 error_fields = ${sql.val(fields.slice(0, 20))}::text[],
                 reconcile_since = ${answer.state === 'unknown' ? now : null},
                 updated_at = ${now}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${parcelId}::uuid
             AND state = 'requesting'`.execute(trx),
    );
  }

  /**
   * The label job gave up (its retries ran out): no parcel stays in flight. A parcel that was sent
   * may exist at the carrier, so it is `unknown` and goes on the reconcile list; one never sent is
   * refused. The shipment then fails, freeing its orders to be labelled again.
   */
  async abandon(ctx: TenantContext, shipmentId: string): Promise<ShipmentStatus | undefined> {
    const now = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`UPDATE app.parcels
                   SET state = 'unknown', error_code = 'carrier.no_answer',
                       reconcile_since = coalesce(reconcile_since, ${now}), updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                   AND state = 'requesting'`.execute(trx);
      await sql`UPDATE app.parcels
                   SET state = 'invalid', error_code = 'carrier.unavailable', updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                   AND state = 'pending'`.execute(trx);
    });
    return this.settle(ctx, shipmentId);
  }

  /** The worker found a reason not to buy (EVRI-4: the address had to be shortened). */
  async refuse(ctx: TenantContext, shipmentId: string, refusal: LabelRefusal): Promise<void> {
    const now = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ status: ShipmentStatus }>`
        SELECT status FROM app.shipments
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid FOR UPDATE`.execute(
        trx,
      );
      if (rows[0]?.status !== 'requested') return;
      const { rows: sent } = await sql`SELECT 1 FROM app.parcels
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
           AND state <> 'pending'`.execute(trx);
      if (sent.length > 0) return;
      await sql`UPDATE app.shipments SET status = 'failed', updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(
        trx,
      );
      await sql`UPDATE app.shipment_orders SET live = false
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid`.execute(
        trx,
      );
      await sql`UPDATE app.label_batch_items SET refusal = ${refusal}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid`.execute(
        trx,
      );
      if (refusal === 'address_not_confirmed') {
        await sql`UPDATE app.orders o SET address_shortened = true, updated_at = ${now}
                    FROM app.shipment_orders so
                   WHERE so.workspace_id = ${ctx.workspaceId}::uuid
                     AND so.shipment_id = ${shipmentId}::uuid
                     AND o.workspace_id = so.workspace_id AND o.id = so.order_id`.execute(trx);
      }
    });
  }

  async labelStored(ctx: TenantContext, shipmentId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.shipments SET label_stored = true, updated_at = ${this.#now()}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(trx),
    );
  }

  /**
   * Once every parcel has an answer: all created makes the shipment created and moves its orders
   * to Label created; any refused or unknown parcel fails it, so its orders may be labelled again,
   * and the parcels already bought go on the reconcile list (EVRI-6). Idempotent.
   */
  async settle(ctx: TenantContext, shipmentId: string): Promise<ShipmentStatus | undefined> {
    const now = this.#now();
    // Bound: dispatch's stock moves, pushes, expiry job and notices commit with the status.
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows: members } = await sql<{ order_id: string }>`
        SELECT order_id FROM app.shipment_orders
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
         ORDER BY order_id`.execute(trx);
      // Orders first, by id, then the shipment: the lock order of every label path.
      await this.#lockOrders(
        trx,
        ctx,
        members.map((m) => m.order_id),
      );
      const { rows } = await sql<{ status: ShipmentStatus }>`
        SELECT status FROM app.shipments
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid FOR UPDATE`.execute(
        trx,
      );
      const status = rows[0]?.status;
      if (status !== 'requested') return status;
      const parcels = await this.#parcels(trx, ctx, shipmentId);
      if (parcels.some((p) => p.state === 'pending' || p.state === 'requesting')) {
        return 'requested';
      }
      const ok = parcels.every((p) => p.state === 'created');
      if (!ok) {
        await sql`UPDATE app.shipments SET status = 'failed', updated_at = ${now}
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(
          trx,
        );
        await sql`UPDATE app.shipment_orders SET live = false
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid`.execute(
          trx,
        );
        await sql`UPDATE app.parcels SET reconcile_since = ${now}, updated_at = ${now}
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                     AND state = 'created' AND reconcile_since IS NULL`.execute(trx);
        return 'failed';
      }
      await sql`UPDATE app.shipments SET status = 'created', tracking_number = ${parcels[0]?.barcode ?? null},
                       labelled_at = ${now}, updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(
        trx,
      );
      // SHP-8: an order with lines still to label stays Awaiting dispatch.
      for (const m of members) {
        if (await this.#covered(trx, ctx, m.order_id)) {
          await this.#moveOrder(trx, ctx, m.order_id, 'label_created', false);
        }
      }
      // SHP-4, TRK-1: dispatch when the workspace says so, and one push per member.
      if (this.#dispatch !== undefined) {
        await this.#release(
          trx,
          bound,
          this.#dispatch,
          shipmentId,
          await this.#members(trx, ctx, shipmentId),
        );
      }
      return 'created';
    });
  }

  // ---- Void and reconcile (SHP-5, EVRI-6) ---------------------------------------------------

  /**
   * Void in OmniBridge (SHP-5, EVRI-6): no carrier call. Every order on the label returns to
   * Awaiting dispatch and stays grouped; its parcels go on the reconcile list once. 409 while the
   * label is still being bought. Until the first tracking push is sent, a void also undoes the
   * auto-dispatch (ADR-089 3): the stock comes back once per line, the dispatch date clears and
   * the deletion date is worked out again; the held pushes are cancelled. Once a push is on its
   * way or sent, `tracking_sent`.
   */
  async voidShipment(ctx: TenantContext, shipmentId: string): Promise<ShipmentView> {
    const now = this.#now();
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows: all } = await sql<{ order_id: string }>`
        SELECT order_id FROM app.shipment_orders
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
         ORDER BY order_id`.execute(trx);
      if (all.length === 0) throw new ShipmentRefused('not_found');
      const orders = await this.#lockOrders(
        trx,
        ctx,
        all.map((m) => m.order_id),
      );
      if (orders.size !== all.length) throw new ShipmentRefused('not_found');
      const { rows } = await sql<{ status: ShipmentStatus }>`
        SELECT status FROM app.shipments
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid FOR UPDATE`.execute(
        trx,
      );
      if (rows[0]?.status !== 'created') throw new ShipmentRefused('conflict');
      // The pushes under their row locks: a worker's claim waits for this, or this sees it.
      const { rows: pushes } = await sql<{
        id: string;
        state: string;
        attempts: string;
        first_attempted_at: Date | null;
      }>`
        SELECT w.id, w.state, w.attempts, w.first_attempted_at FROM app.outbound_writes w
          JOIN app.shipment_orders so
            ON so.workspace_id = w.workspace_id AND so.tracking_write_id = w.id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.shipment_id = ${shipmentId}::uuid
         ORDER BY w.id
           FOR UPDATE OF w`.execute(trx);
      // A push that was tried may have reached the channel, even when its answer was an error.
      // F-M12-end-02: ever tried, even before an admin's re-send restarted its attempts.
      if (
        pushes.some(
          (p) =>
            p.state === 'sending' ||
            p.state === 'sent' ||
            Number(p.attempts) > 0 ||
            p.first_attempted_at !== null,
        )
      ) {
        throw new ShipmentRefused('tracking_sent');
      }
      const members = await this.#members(trx, ctx, shipmentId);
      if (members.length === 0) throw new ShipmentRefused('conflict');
      const ports = this.#dispatch;
      for (const m of members) {
        // Shipped by the channel's own word, or delivered since: the label stands.
        const shipped =
          m.channelShippedAt !== null ||
          (m.status === 'dispatched' && m.dispatchedAt === null) ||
          ['delivered', 'partly_refunded', 'refunded', 'returned'].includes(m.status);
        if (shipped) throw new ShipmentRefused('tracking_sent');
        const expected =
          m.status === 'label_created' ||
          m.status === 'dispatched' ||
          (m.status === 'awaiting_dispatch' && m.lineIds !== null);
        if (!expected) throw new ShipmentRefused('conflict');
        if (m.dispatchedAt !== null && ports === undefined) throw new ShipmentRefused('conflict');
      }
      await sql`UPDATE app.outbound_writes SET state = 'cancelled', claimed_at = NULL,
                       updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid
                   AND id = ANY (${sql.val(pushes.map((p) => p.id))}::uuid[])
                   AND state IN ('pending', 'failed') AND attempts = 0
                   AND first_attempted_at IS NULL`.execute(trx);
      await sql`UPDATE app.shipments SET status = 'voided', voided_at = ${now}, updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(
        trx,
      );
      await sql`UPDATE app.shipment_orders SET live = false
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid`.execute(
        trx,
      );
      await sql`UPDATE app.parcels SET state = 'voided', reconcile_since = coalesce(reconcile_since, ${now}),
                       updated_at = ${now}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                   AND state = 'created'`.execute(trx);
      for (const m of members) {
        if (m.dispatchedAt !== null && ports !== undefined) {
          await this.#undispatchMember(trx, bound, ports, shipmentId, m);
        } else if (m.status === 'label_created') {
          await this.#moveOrder(trx, ctx, m.orderId, 'awaiting_dispatch', true);
        }
        // F-M12-end-06: whatever `alerted` said when read (a watch may have raced this void).
        if (ports !== undefined) {
          await ports.notifier.resolve(bound, 'tracking.unconfirmed', {
            kind: 'order',
            id: m.orderId,
          });
          // ADR-090 (6): the label of an order the channel cancelled is voided.
          await ports.notifier.resolve(bound, 'shipping.cancelled_after_dispatch', {
            kind: 'order',
            id: m.orderId,
          });
        }
      }
      const view = await this.#view(trx, ctx, shipmentId);
      if (view === undefined) throw new ShipmentRefused('not_found');
      return view;
    });
  }

  async reconcile(
    ctx: TenantContext,
    page: { limit: number; offset: number },
  ): Promise<{ rows: ReconcileRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM app.parcels
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND reconcile_since IS NOT NULL AND reconciled_at IS NULL`.execute(trx);
      const { rows } = await sql<{
        id: string;
        shipment_id: string;
        carrier_account_id: string;
        barcode: string | null;
        client_uid: string;
        state: ParcelState;
        reconcile_since: Date;
        refs: string[] | null;
      }>`
        SELECT p.id, p.shipment_id, p.carrier_account_id, p.barcode, p.client_uid, p.state,
               p.reconcile_since,
               (SELECT array_agg(o.external_order_id ORDER BY so.position)
                  FROM app.shipment_orders so
                  JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
                 WHERE so.workspace_id = p.workspace_id AND so.shipment_id = p.shipment_id) AS refs
          FROM app.parcels p
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid
           AND p.reconcile_since IS NOT NULL AND p.reconciled_at IS NULL
         ORDER BY p.reconcile_since, p.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      return {
        total: Number(count[0]?.n ?? 0),
        rows: rows.map((r) => ({
          parcelId: r.id,
          shipmentId: r.shipment_id,
          carrierAccountId: r.carrier_account_id,
          barcode: r.barcode,
          clientUid: r.client_uid,
          reason: r.state === 'unknown' ? 'unknown' : 'voided',
          since: r.reconcile_since,
          orderRefs: r.refs ?? [],
        })),
      };
    });
  }

  async markReconciled(ctx: TenantContext, parcelId: string): Promise<boolean> {
    const res = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.parcels SET reconciled_at = ${this.#now()}, updated_at = ${this.#now()}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${parcelId}::uuid
             AND reconcile_since IS NOT NULL AND reconciled_at IS NULL`.execute(trx),
    );
    return Number(res.numAffectedRows ?? 0n) > 0;
  }

  // ---- ADR-081: the address changed after the label was printed ------------------------------

  /**
   * A user checked the order after its address changed (ADR-081): the flag clears and, where its
   * label is bought, what was held goes now: the dispatch (when the workspace says so) and the
   * tracking push. False when the order is not visible.
   */
  async confirmAddressCheck(ctx: TenantContext, orderId: string): Promise<boolean> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const locked = await this.#lockOrders(trx, ctx, [orderId]);
      if (locked.size === 0) return false;
      await sql`UPDATE app.orders SET address_changed_after_label = false, updated_at = ${this.#now()}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${orderId}::uuid`.execute(
        trx,
      );
      const ports = this.#dispatch;
      if (ports === undefined) return true;
      const { rows } = await sql<{ shipment_id: string }>`
        SELECT so.shipment_id FROM app.shipment_orders so
          JOIN app.shipments s ON s.workspace_id = so.workspace_id AND s.id = so.shipment_id
         WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.order_id = ${orderId}::uuid
           AND so.live AND s.status = 'created'
         ORDER BY so.shipment_id`.execute(trx);
      for (const r of rows) {
        await this.#release(
          trx,
          bound,
          ports,
          r.shipment_id,
          await this.#members(trx, ctx, r.shipment_id, orderId),
        );
      }
      return true;
    });
  }

  // ---- Internals ------------------------------------------------------------------------------

  /** SHP-8: every line of the order is on a live label. */
  async #covered(trx: Transaction<MainDb>, ctx: TenantContext, orderId: string): Promise<boolean> {
    const { rows } = await sql<{ open: string }>`
      SELECT count(*) AS open FROM app.order_lines l
       WHERE l.workspace_id = ${ctx.workspaceId}::uuid AND l.order_id = ${orderId}::uuid
         AND l.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                          WHERE so.workspace_id = l.workspace_id AND so.order_id = l.order_id
                            AND so.live AND (so.line_ids IS NULL OR l.id = ANY (so.line_ids)))`.execute(
      trx,
    );
    return Number(rows[0]?.open ?? 0) === 0;
  }

  async #orderLineIds(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    orderId: string,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM app.order_lines
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${orderId}::uuid
         AND removed_at IS NULL`.execute(trx);
    return rows.map((r) => r.id);
  }

  // ---- Dispatch and tracking (SHP-4, SHP-8, TRK-1; ADR-089 3) --------------------------------

  async #settingsIn(trx: Transaction<MainDb>, ctx: TenantContext): Promise<ShippingSettings> {
    const { rows } = await sql<{
      auto_dispatch_on_label: boolean;
      label_format: LabelFormat;
      packaging_allowance_g: string;
      packing_slip_enabled: boolean;
      tracking_hold_minutes: string;
    }>`SELECT auto_dispatch_on_label, label_format, packaging_allowance_g, packing_slip_enabled,
              tracking_hold_minutes
         FROM app.shipping_settings WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx);
    const r = rows[0];
    if (r === undefined) return DEFAULT_SHIPPING_SETTINGS;
    return {
      autoDispatchOnLabel: r.auto_dispatch_on_label,
      labelFormat: r.label_format,
      packagingAllowanceG: Number(r.packaging_allowance_g),
      packingSlipEnabled: r.packing_slip_enabled,
      trackingHoldMinutes: Number(r.tracking_hold_minutes),
    };
  }

  /** The live members of a created shipment, as dispatch and tracking need them. */
  async #members(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    shipmentId: string,
    orderId?: string,
  ): Promise<Member[]> {
    const { rows } = await sql<{
      order_id: string;
      company_id: string;
      channel_account_id: string;
      provider: ShippingChannel;
      external_order_id: string;
      status: OrderStatus;
      stock_moves: boolean;
      address_changed_after_label: boolean;
      overdue_noticed_at: Date | null;
      line_ids: string[] | null;
      dispatched_at: Date | null;
      order_dispatched_at: Date | null;
      channel_shipped_at: Date | null;
      channel_cancelled_at: Date | null;
      pii_subject: string | null;
      tracking_write_id: string | null;
      alerted_at: Date | null;
    }>`
      SELECT so.order_id, o.company_id, o.channel_account_id, o.provider, o.external_order_id,
             o.status, o.stock_moves, o.address_changed_after_label, o.overdue_noticed_at,
             so.line_ids, so.dispatched_at, o.dispatched_at AS order_dispatched_at,
             o.channel_shipped_at, o.channel_cancelled_at,
             CASE WHEN o.pii_ref IS NOT NULL AND o.pii_deleted_at IS NULL THEN o.pii_subject END
               AS pii_subject,
             so.tracking_write_id, so.alerted_at
        FROM app.shipment_orders so
        JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
       WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.shipment_id = ${shipmentId}::uuid
         AND so.live AND (${orderId ?? null}::uuid IS NULL OR so.order_id = ${orderId ?? null}::uuid)
       ORDER BY so.position`.execute(trx);
    return rows.map((r) => ({
      orderId: r.order_id,
      companyId: r.company_id,
      channelAccountId: r.channel_account_id,
      provider: r.provider,
      orderRef: r.external_order_id,
      status: r.status,
      stockMoves: r.stock_moves,
      addressChanged: r.address_changed_after_label,
      overdueNoticed: r.overdue_noticed_at !== null,
      lineIds: r.line_ids,
      dispatchedAt: r.dispatched_at,
      orderDispatchedAt: r.order_dispatched_at,
      channelShippedAt: r.channel_shipped_at,
      channelCancelledAt: r.channel_cancelled_at,
      piiSubject: r.pii_subject,
      trackingWriteId: r.tracking_write_id,
      alerted: r.alerted_at !== null,
    }));
  }

  /** A member's lines on this shipment: all of the order's, or the ones it carries (SHP-8). */
  async #memberLines(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    m: Pick<Member, 'orderId' | 'lineIds'>,
  ): Promise<MemberLine[]> {
    const { rows } = await sql<{
      id: string;
      external_line_id: string;
      listing_id: string | null;
      quantity: string;
    }>`
      SELECT id, external_line_id, listing_id, quantity FROM app.order_lines
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${m.orderId}::uuid
         AND removed_at IS NULL
         AND (${m.lineIds === null}::boolean OR id = ANY (${sql.val(m.lineIds ?? [])}::uuid[]))
       ORDER BY line_no`.execute(trx);
    return rows.map((r) => ({
      id: r.id,
      externalLineId: r.external_line_id,
      listingId: r.listing_id,
      quantity: Number(r.quantity),
    }));
  }

  /**
   * After the label (or the user's address check): each member not held for its changed address
   * is dispatched, when the workspace says so, and gets its tracking push. Idempotent: a member
   * already dispatched or pushed is left alone.
   */
  async #release(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    ports: DispatchPorts,
    shipmentId: string,
    members: readonly Member[],
  ): Promise<void> {
    const ready = members.filter((m) => !m.addressChanged);
    if (ready.length === 0) return;
    const settings = await this.#settingsIn(trx, ctx);
    // F-M12-end-01: an order already dispatched (by its channel, or before this label) keeps its
    // stock move and its date; this label never dispatches it again.
    const toDispatch = settings.autoDispatchOnLabel
      ? ready.filter(
          (m) =>
            m.dispatchedAt === null &&
            m.orderDispatchedAt === null &&
            m.channelShippedAt === null &&
            !SHIPPED_STATUSES.includes(m.status),
        )
      : [];
    const lines = new Map<string, MemberLine[]>();
    for (const m of ready) lines.set(m.orderId, await this.#memberLines(trx, ctx, m));
    // Every stock row this will touch, once, in component order (F-M10-end-10), after the orders.
    const moving = toDispatch
      .filter((m) => m.stockMoves)
      .flatMap((m) => lines.get(m.orderId) ?? [])
      .filter((l) => l.listingId !== null);
    await ports.stock.lockFor(ctx, {
      listingIds: [...new Set(moving.map((l) => l.listingId ?? ''))],
      orderLineIds: moving.map((l) => l.id),
    });
    for (const m of toDispatch) {
      await this.#dispatchMember(trx, ctx, ports, shipmentId, m, lines.get(m.orderId) ?? []);
    }
    const { rows } = await sql<{
      labelled_at: Date | null;
      provider: 'evri' | 'dpd';
      service_code: string;
    }>`
      SELECT labelled_at, provider, service_code FROM app.shipments
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(trx);
    const shipment = rows[0];
    if (shipment === undefined) return;
    const labelledAt = shipment.labelled_at ?? this.#now();
    const barcodes = (await this.#parcels(trx, ctx, shipmentId))
      .filter((p) => p.state === 'created' && p.barcode !== null)
      .map((p) => p.barcode ?? '');
    for (const m of ready) {
      if (m.trackingWriteId !== null || barcodes.length === 0) continue;
      const push = trackingPush(m, lines.get(m.orderId) ?? [], {
        id: shipmentId,
        carrier: shipment.provider,
        service: shipment.service_code,
        barcodes,
        shippedAt: labelledAt,
      });
      const { id } = await ports.tracking.enqueue(ctx, {
        channelAccountId: m.channelAccountId,
        provider: m.provider,
        operation: push.operation,
        urgent: false,
        idempotencyKey: `tracking:${shipmentId}:${m.orderId}`,
        payload: push.payload,
        // ADR-089 3: held so a void in that window undoes everything.
        notBefore: new Date(labelledAt.getTime() + settings.trackingHoldMinutes * 60_000),
      });
      await sql`UPDATE app.shipment_orders SET tracking_write_id = ${id}::uuid
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                   AND order_id = ${m.orderId}::uuid`.execute(trx);
    }
  }

  /**
   * SHP-4: the member's lines leave stock (once, INV-3) and, once every line of the order has been
   * dispatched, the order is Dispatched, its deletion date moves (DEL-1) and a 30-day warning
   * resolves.
   */
  async #dispatchMember(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    ports: DispatchPorts,
    shipmentId: string,
    m: Member,
    lines: readonly { id: string; listingId: string | null; quantity: number }[],
  ): Promise<void> {
    const now = this.#now();
    if (m.stockMoves) {
      for (const l of lines) {
        if (l.listingId === null) continue;
        await ports.stock.dispatch(ctx, {
          orderLineId: l.id,
          listingId: l.listingId,
          quantity: l.quantity,
          companyId: m.companyId,
        });
      }
    }
    await sql`UPDATE app.shipment_orders SET dispatched_at = ${now}
               WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
                 AND order_id = ${m.orderId}::uuid`.execute(trx);
    const { rows } = await sql<{ open: string }>`
      SELECT count(*) AS open FROM app.order_lines l
       WHERE l.workspace_id = ${ctx.workspaceId}::uuid AND l.order_id = ${m.orderId}::uuid
         AND l.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM app.shipment_orders so
                          WHERE so.workspace_id = l.workspace_id AND so.order_id = l.order_id
                            AND so.live AND so.dispatched_at IS NOT NULL
                            AND (so.line_ids IS NULL OR l.id = ANY (so.line_ids)))`.execute(trx);
    if (Number(rows[0]?.open ?? 0) > 0) return;
    await this.#moveOrder(trx, ctx, m.orderId, 'dispatched', false);
    await sql`UPDATE app.orders SET dispatched_at = ${now}, overdue_noticed_at = NULL,
                     updated_at = ${now}
               WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${m.orderId}::uuid`.execute(
      trx,
    );
    await ports.piiExpiry(ctx, { orderId: m.orderId, reason: 'dispatch' });
    if (m.overdueNoticed) {
      await ports.notifier.resolve(ctx, 'orders.not_dispatched', { kind: 'order', id: m.orderId });
    }
  }

  /**
   * ADR-089 3: the void of a dispatched label before any push was sent. Each line this label
   * dispatched gets one reversal (keyed by the shipment); a fully dispatched order returns to
   * Awaiting dispatch with no dispatch date, and its deletion date is worked out again.
   * ADR-097 4: an order the channel cancelled meanwhile goes on to Cancelled instead, as any
   * cancellation does: its lines' reservations are released and its buyer record is deleted.
   */
  async #undispatchMember(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    ports: DispatchPorts,
    shipmentId: string,
    m: Member,
  ): Promise<void> {
    const lines = (await this.#memberLines(trx, ctx, m)).filter((l) => l.listingId !== null);
    if (m.stockMoves && lines.length > 0) {
      await ports.stock.lockFor(ctx, {
        listingIds: [...new Set(lines.map((l) => l.listingId ?? ''))],
        orderLineIds: lines.map((l) => l.id),
      });
      for (const l of lines) {
        await ports.stock.reverseDispatch(ctx, {
          orderLineId: l.id,
          listingId: l.listingId ?? '',
          quantity: l.quantity,
          companyId: m.companyId,
          shipmentId,
        });
      }
    }
    const cancelled = m.status === 'dispatched' && m.channelCancelledAt !== null;
    if (cancelled && m.stockMoves) {
      for (const l of lines) {
        await ports.stock.release(ctx, {
          orderLineId: l.id,
          listingId: l.listingId ?? '',
          quantity: l.quantity,
          companyId: m.companyId,
        });
      }
    }
    if (m.status === 'dispatched') {
      await this.#moveOrder(trx, ctx, m.orderId, 'awaiting_dispatch', true);
      if (cancelled) await this.#moveOrder(trx, ctx, m.orderId, 'cancelled', false);
      await sql`UPDATE app.orders SET dispatched_at = NULL,
                       cancelled_at = CASE WHEN ${cancelled}::boolean
                                           THEN coalesce(cancelled_at, channel_cancelled_at)
                                           ELSE cancelled_at END,
                       updated_at = ${this.#now()}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${m.orderId}::uuid`.execute(
        trx,
      );
      if (!cancelled) {
        await ports.piiExpiry(ctx, { orderId: m.orderId, reason: 'void' });
      } else if (m.piiSubject !== null) {
        await ports.cancelPii(ctx, { orderId: m.orderId, piiSubject: m.piiSubject });
      }
    }
  }

  /** SHP-8: the order's lines on live labels: `whole` when one carries the whole order. */
  async #liveLines(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    orderId: string,
  ): Promise<{ whole: string | null; lines: Map<string, string> }> {
    const { rows } = await sql<{ shipment_id: string; line_ids: string[] | null }>`
      SELECT shipment_id, line_ids FROM app.shipment_orders
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${orderId}::uuid AND live`.execute(
      trx,
    );
    const lines = new Map<string, string>();
    let whole: string | null = null;
    for (const r of rows) {
      if (r.line_ids === null) whole = r.shipment_id;
      for (const id of r.line_ids ?? []) lines.set(id, r.shipment_id);
    }
    return { whole, lines };
  }

  async #lockOrders(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    ids: readonly string[],
  ): Promise<Map<string, LockedOrder>> {
    if (ids.length === 0) return new Map();
    const { rows } = await sql<LockedOrder>`
      SELECT ${ORDER_LOCK_COLUMNS} FROM app.orders
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ANY (${sql.val([...ids])}::uuid[])
       ORDER BY id
       FOR UPDATE`.execute(trx);
    return new Map(rows.map((r) => [r.id, r]));
  }

  async #carriers(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    ids: readonly string[],
  ): Promise<Map<string, { id: string; provider: 'evri' | 'dpd'; needsReauth: boolean }>> {
    const { rows } = await sql<{
      id: string;
      provider: 'evri' | 'dpd';
      needs_reauth_at: Date | null;
    }>`
      SELECT id, provider, needs_reauth_at FROM app.channel_accounts
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ANY (${sql.val([...new Set(ids)])}::uuid[])
         AND provider IN ('evri', 'dpd') AND archived_at IS NULL`.execute(trx);
    return new Map(
      rows.map((r) => [
        r.id,
        { id: r.id, provider: r.provider, needsReauth: r.needs_reauth_at !== null },
      ]),
    );
  }

  async #liveShipment(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    orderId: string,
  ): Promise<string | null> {
    const { rows } = await sql<{ shipment_id: string }>`
      SELECT shipment_id FROM app.shipment_orders
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${orderId}::uuid AND live`.execute(
      trx,
    );
    return rows[0]?.shipment_id ?? null;
  }

  /** A Ship together repeat: the batch of the live shipment made under this key, if any. */
  async #repeatBatch(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    key: string,
  ): Promise<string | null> {
    const { rows } = await sql<{ batch_id: string }>`
      SELECT i.batch_id FROM app.shipments s
        JOIN app.label_batch_items i ON i.workspace_id = s.workspace_id AND i.shipment_id = s.id
       WHERE s.workspace_id = ${ctx.workspaceId}::uuid
         AND s.idempotency_key LIKE ${`${key}#%`}
         AND s.status IN ('requested', 'created')
       ORDER BY s.created_at DESC LIMIT 1`.execute(trx);
    return rows[0]?.batch_id ?? null;
  }

  /**
   * One shipment, its orders (earliest first, with their cost shares) and its parcels. The key is
   * the request's base and a running number, so a voided or failed request never blocks the next.
   */
  async #createShipment(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    input: {
      members: readonly LockedOrder[];
      /** SHP-8: the lines of a one-order shipment; null for whole orders. */
      lineIds: readonly string[] | null;
      carrier: { id: string; provider: 'evri' | 'dpd' };
      serviceCode: string;
      parcels: readonly { weightG: number }[];
      confirmShortened: boolean;
      idempotencyBase: string;
      groupId: string | null;
      userId: string | null;
    },
  ): Promise<string> {
    const now = this.#now();
    const id = randomUUID();
    const lead = input.members[0];
    if (lead === undefined) throw new Error('a shipment needs an order');
    const { rows: tries } = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM app.shipments
       WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND idempotency_key LIKE ${`${input.idempotencyBase}#%`}`.execute(trx);
    const key = `${input.idempotencyBase}#${String(Number(tries[0]?.n ?? 0) + 1)}`;
    const { rows: cost } = await sql<{ cost_pence: string; vat_rate_bp: string }>`
      SELECT cost_pence, vat_rate_bp FROM app.carrier_service_costs
       WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND channel_account_id = ${input.carrier.id}::uuid
         AND service_code = ${input.serviceCode}`.execute(trx);
    const costPence = big(cost[0]?.cost_pence ?? null);
    const { rows: fmt } = await sql<{ label_format: LabelFormat }>`
      SELECT label_format FROM app.shipping_settings
       WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx);
    await sql`
      INSERT INTO app.shipments (workspace_id, id, company_id, carrier_account_id, provider,
                                 service_code, status, idempotency_key, group_id, label_format,
                                 confirm_shortened, cost_pence, vat_rate_bp, created_by,
                                 created_at, updated_at)
      VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${lead.company_id}::uuid,
              ${input.carrier.id}::uuid, ${input.carrier.provider}, ${input.serviceCode},
              'requested', ${key}, ${input.groupId}::uuid,
              ${fmt[0]?.label_format ?? DEFAULT_SHIPPING_SETTINGS.labelFormat},
              ${input.confirmShortened}, ${costPence?.toString() ?? null}::bigint,
              ${cost[0]?.vat_rate_bp ?? null}::bigint, ${input.userId}::uuid, ${now}, ${now})`.execute(
      trx,
    );
    const shares = costPence === null ? null : labelCostShares(costPence, input.members.length);
    for (const [i, m] of input.members.entries()) {
      await sql`
        INSERT INTO app.shipment_orders (workspace_id, shipment_id, order_id, company_id, position,
                                         cost_share_pence, line_ids)
        VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${m.id}::uuid, ${m.company_id}::uuid,
                ${i + 1}, ${shares?.[i]?.toString() ?? null}::bigint,
                ${input.lineIds === null ? null : sql.val([...input.lineIds])}::uuid[])`.execute(
        trx,
      );
    }
    // ADR-090 (4): a parcel's client UID is its own UUID, unique across every workspace that
    // shares an Evri account, so a relabel or another channel's same reference never repeats one.
    for (const [i, p] of input.parcels.entries()) {
      const parcelId = randomUUID();
      await sql`
        INSERT INTO app.parcels (workspace_id, id, shipment_id, company_id, carrier_account_id,
                                 parcel_no, client_uid, weight_g, state, created_at, updated_at)
        VALUES (${ctx.workspaceId}::uuid, ${parcelId}::uuid, ${id}::uuid,
                ${lead.company_id}::uuid, ${input.carrier.id}::uuid, ${i + 1},
                ${parcelId}, ${p.weightG}, 'pending', ${now}, ${now})`.execute(trx);
    }
    return id;
  }

  async #parcels(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    shipmentId: string,
  ): Promise<ParcelRow[]> {
    const { rows } = await sql<{
      id: string;
      parcel_no: string;
      client_uid: string;
      weight_g: string;
      state: ParcelState;
      barcode: string | null;
      error_code: string | null;
      error_fields: string[];
    }>`
      SELECT id, parcel_no, client_uid, weight_g, state, barcode, error_code, error_fields
        FROM app.parcels
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND shipment_id = ${shipmentId}::uuid
       ORDER BY parcel_no`.execute(trx);
    return rows.map((r) => ({
      id: r.id,
      parcelNo: Number(r.parcel_no),
      clientUid: r.client_uid,
      weightG: Number(r.weight_g),
      state: r.state,
      barcode: r.barcode,
      errorCode: r.error_code,
      errorFields: r.error_fields,
    }));
  }

  /** An order's status by the table (FA-10), with its status event; `labelVoid` for a void. */
  async #moveOrder(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    orderId: string,
    to: OrderStatus,
    labelVoid: boolean,
  ): Promise<void> {
    const now = this.#now();
    const { rows } = await sql<{ status: OrderStatus; raw_status: string; company_id: string }>`
      SELECT status, raw_status, company_id FROM app.orders
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${orderId}::uuid`.execute(trx);
    const o = rows[0];
    if (o === undefined) return;
    const next = nextOrderStatus(o.status, to, { labelVoid });
    if (next === o.status) return;
    await sql`UPDATE app.orders SET status = ${next}, updated_at = ${now}
               WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${orderId}::uuid`.execute(
      trx,
    );
    await sql`
      INSERT INTO app.order_status_events
        (workspace_id, id, company_id, order_id, status, raw_status, source_at, created_at)
      VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${o.company_id}::uuid,
              ${orderId}::uuid, ${next}, ${o.raw_status}, ${now}, ${now})`.execute(trx);
  }

  async #view(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    shipmentId: string,
  ): Promise<ShipmentView | undefined> {
    const { rows } = await sql<{
      id: string;
      carrier_account_id: string;
      provider: 'evri' | 'dpd';
      service_code: string;
      status: ShipmentStatus;
      tracking_number: string | null;
      cost_pence: string | null;
      vat_rate_bp: string | null;
      label_stored: boolean;
      label_format: LabelFormat;
      created_at: Date;
      voided_at: Date | null;
    }>`
      SELECT id, carrier_account_id, provider, service_code, status, tracking_number, cost_pence,
             vat_rate_bp, label_stored, label_format, created_at, voided_at
        FROM app.shipments
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${shipmentId}::uuid`.execute(trx);
    const s = rows[0];
    if (s === undefined) return undefined;
    // An order of a company the user cannot see is listed by ID only (ARCHITECTURE 6.1).
    const { rows: members } = await sql<{
      order_id: string;
      external_order_id: string | null;
      cost_share_pence: string | null;
    }>`
      SELECT so.order_id, o.external_order_id, so.cost_share_pence
        FROM app.shipment_orders so
        LEFT JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
       WHERE so.workspace_id = ${ctx.workspaceId}::uuid AND so.shipment_id = ${shipmentId}::uuid
       ORDER BY so.position`.execute(trx);
    return {
      id: s.id,
      carrierAccountId: s.carrier_account_id,
      provider: s.provider,
      serviceCode: s.service_code,
      status: s.status,
      trackingNumber: s.tracking_number,
      parcels: await this.#parcels(trx, ctx, shipmentId),
      orders: members.map((m) => ({
        orderId: m.order_id,
        orderRef: m.external_order_id,
        costSharePence: big(m.cost_share_pence),
      })),
      costPence: big(s.cost_pence),
      vatRateBp: s.vat_rate_bp === null ? null : Number(s.vat_rate_bp),
      labelStored: s.label_stored,
      labelFormat: s.label_format,
      createdAt: s.created_at,
      voidedAt: s.voided_at,
    };
  }
}
