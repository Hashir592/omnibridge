import { sql, type RawBuilder } from 'kysely';

/** TRK-2: the order has a live label whose push raised the 4-hour alert and is still not taken. */
export function trackingNotConfirmed(order: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM app.shipment_orders x
      JOIN app.outbound_writes xw ON xw.workspace_id = x.workspace_id AND xw.id = x.tracking_write_id
     WHERE x.workspace_id = ${order}.workspace_id AND x.order_id = ${order}.id
       AND x.live AND x.alerted_at IS NOT NULL AND xw.state <> 'sent')`;
}
