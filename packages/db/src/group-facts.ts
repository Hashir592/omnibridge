import type { DeliveryLevel, DeliveryService, TenantContext } from '@omnibridge/core';
import { sql, type RawBuilder } from 'kysely';

/** ORD-9: what is worth a look before a group is packed as one. */
export type OrderGroupWarning =
  'different_ship_by' | 'different_service' | 'address_shortened' | 'unmapped';

/** The answers of `GROUP_FACTS` over a group's members. */
export interface GroupFactsRow {
  mixed_ship_by: boolean | null;
  mixed_service: boolean | null;
  any_shortened: boolean | null;
  any_unmapped: boolean | null;
  earliest_ship_by: Date | null;
}

/**
 * ORD-9: the facts behind a group's warnings, over all its members `m` (an aggregate), so a row of
 * Orders and of the shipping desk says what the group itself says, also when a filter hides the
 * member that causes it. Two services differ when both levels are known: an order without one, or
 * with a code we do not know, says nothing (ADR-122 4).
 */
export const GROUP_FACTS = sql`
  count(DISTINCT (m.ship_by AT TIME ZONE 'Europe/London')::date) > 1 AS mixed_ship_by,
  count(DISTINCT m.delivery_level) > 1 AS mixed_service,
  bool_or(m.address_shortened) AS any_shortened, bool_or(m.unmapped) AS any_unmapped,
  min(m.ship_by) AS earliest_ship_by`;

/** The facts as a row `gs` or `f` hands them on. */
export const groupFactsOf = (row: string): RawBuilder<unknown> => {
  const r = sql.raw(row);
  return sql`${r}.mixed_ship_by, ${r}.mixed_service, ${r}.any_shortened, ${r}.any_unmapped,
    ${r}.earliest_ship_by`;
};

export function groupWarnings(f: GroupFactsRow): OrderGroupWarning[] {
  const warnings: OrderGroupWarning[] = [];
  if (f.mixed_ship_by === true) warnings.push('different_ship_by');
  if (f.mixed_service === true) warnings.push('different_service');
  if (f.any_shortened === true) warnings.push('address_shortened');
  if (f.any_unmapped === true) warnings.push('unmapped');
  return warnings;
}

/** ORD-9: the service of an orders row, as every read hands it on. */
export const deliveryServiceOfRow = (r: {
  delivery_service: string | null;
  delivery_level: DeliveryLevel | null;
}): DeliveryService | null =>
  r.delivery_service === null ? null : { code: r.delivery_service, level: r.delivery_level };

/** The states of an order that has its label (C3.4: "already dispatched"). */
export const LABELLED = sql`('label_created', 'dispatched', 'delivered')`;

/** An orders row whose buyer record is still held; a tombstone counts at once. */
export const buyerHeld = (row: string): RawBuilder<unknown> => {
  const o = sql.raw(row);
  return sql`${o}.pii_ref IS NOT NULL AND ${o}.pii_deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM app.pii_tombstones x
                     WHERE x.workspace_id = ${o}.workspace_id AND x.pii_ref = ${o}.pii_ref)`;
};

/**
 * SHP-9 (C3.4): the labelled order `sb` that an order waiting to be dispatched (`row`) came after.
 * Not once the earlier label was voided, nor when either buyer record has gone.
 */
export const sameBuyerJoin = (ctx: TenantContext, row: string): RawBuilder<unknown> => {
  const o = sql.raw(row);
  return sql`
    LEFT JOIN app.orders sb
      ON sb.workspace_id = ${ctx.workspaceId}::uuid AND sb.id = ${o}.same_buyer_order_id
     AND ${o}.status = 'awaiting_dispatch' AND sb.status IN ${LABELLED}
     AND ${buyerHeld(row)} AND ${buyerHeld('sb')}`;
};
