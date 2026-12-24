import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { AuditLog, type AuditActor } from './audit.ts';
import type { MainDb } from './schema.ts';
import type { StockEngine } from './stock.ts';
import { withBoundTenant } from './tenant.ts';

/** Why the goods of a refund do not go back in stock. */
export type RefundStockRefusal =
  'not_found' | 'fba' | 'not_dispatched' | 'no_lines' | 'unmapped' | 'more_than_sold';

export class RefundStockRefused extends Error {
  readonly code: RefundStockRefusal;
  constructor(code: RefundStockRefusal) {
    super(`Return to stock refused: ${code}`);
    this.name = 'RefundStockRefused';
    this.code = code;
  }
}

/**
 * "Return to stock" on a refund (T-0902: INV-3, ADR-114 8). A person ticks it once the goods are
 * back. Every line goes back on hand in one transaction with the mark and the audit row, or none.
 */
export class RefundStock {
  readonly #db: Kysely<MainDb>;
  readonly #stock: Pick<StockEngine, 'lockFor' | 'returnToStock'>;
  readonly #audit: AuditLog;

  constructor(db: Kysely<MainDb>, stock: Pick<StockEngine, 'lockFor' | 'returnToStock'>) {
    this.#db = db;
    this.#stock = stock;
    this.#audit = new AuditLog(db);
  }

  /** `moved` is false when it was ticked before: nothing moves again. */
  returnToStock(
    ctx: TenantContext,
    by: { actor: AuditActor; ip?: string },
    orderId: string,
    refundId: string,
  ): Promise<{ moved: boolean }> {
    return withBoundTenant(this.#db, ctx, async (trx, ctx) => {
      // The order first, as everywhere: a second tick, a void and the next sync wait here.
      const { rows: orders } = await sql<{ fba: boolean; gone: boolean; shipped: boolean }>`
        SELECT o.fba, o.status = 'cancelled' AS gone, o.dispatched_at IS NOT NULL AS shipped
          FROM app.orders o
         WHERE o.workspace_id = ${ctx.workspaceId}::uuid AND o.id = ${orderId}::uuid
         FOR NO KEY UPDATE`.execute(trx);
      const { rows: refunds } = await sql<{ return_to_stock: boolean; company_id: string }>`
        SELECT return_to_stock, company_id FROM app.refunds
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${refundId}::uuid
           AND order_id = ${orderId}::uuid`.execute(trx);
      const [order, refund] = [orders[0], refunds[0]];
      if (order === undefined || refund === undefined) throw new RefundStockRefused('not_found');
      if (refund.return_to_stock) return { moved: false };

      const { rows: lines } = await sql<{
        id: string;
        line_id: string;
        listing_id: string | null;
        mapped: boolean;
        fba: boolean;
        sent: boolean;
        quantity: string;
        too_many: boolean;
      }>`
        SELECT rl.id, l.id AS line_id, l.listing_id, g.master_sku_id IS NOT NULL AS mapped, l.fba,
               rl.quantity,
               -- A part of an order can be shipped before the order counts as dispatched (SHP-8).
               EXISTS (SELECT 1 FROM app.shipment_orders so
                        WHERE so.workspace_id = l.workspace_id AND so.order_id = l.order_id
                          AND so.live AND so.dispatched_at IS NOT NULL
                          AND (so.line_ids IS NULL OR l.id = ANY (so.line_ids))) AS sent,
               rl.quantity + coalesce((
                 SELECT sum(x.quantity) FROM app.refund_lines x
                   JOIN app.refunds r ON r.workspace_id = x.workspace_id AND r.id = x.refund_id
                  WHERE x.workspace_id = l.workspace_id AND x.order_line_id = l.id
                    AND r.order_id = l.order_id AND r.return_to_stock), 0) > l.quantity AS too_many
          FROM app.refund_lines rl
          JOIN app.order_lines l ON l.workspace_id = rl.workspace_id AND l.id = rl.order_line_id
          LEFT JOIN app.listings g ON g.workspace_id = l.workspace_id AND g.id = l.listing_id
         WHERE rl.workspace_id = ${ctx.workspaceId}::uuid AND rl.refund_id = ${refundId}::uuid
           AND rl.quantity > 0
         ORDER BY rl.id`.execute(trx);
      if (order.fba || lines.some((l) => l.fba)) throw new RefundStockRefused('fba');
      if (order.gone || !(order.shipped || (lines.length > 0 && lines.every((l) => l.sent)))) {
        throw new RefundStockRefused('not_dispatched');
      }
      if (lines.length === 0) throw new RefundStockRefused('no_lines');
      const goods = lines.flatMap((l) =>
        l.listing_id !== null && l.mapped ? [{ ...l, listing_id: l.listing_id }] : [],
      );
      if (goods.length < lines.length) throw new RefundStockRefused('unmapped');
      if (lines.some((l) => l.too_many)) throw new RefundStockRefused('more_than_sold');

      await this.#stock.lockFor(ctx, {
        listingIds: goods.map((l) => l.listing_id),
        orderLineIds: goods.map((l) => l.line_id),
      });
      for (const l of goods) {
        const { applied } = await this.#stock.returnToStock(ctx, {
          refundLineId: l.id,
          listingId: l.listing_id,
          quantity: Number(l.quantity),
          companyId: refund.company_id,
        });
        // Unmapped since the read above: the whole tick is undone.
        if (!applied) throw new RefundStockRefused('unmapped');
      }
      await sql`
        UPDATE app.refunds SET return_to_stock = true
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${refundId}::uuid`.execute(trx);
      await this.#audit.record(ctx, {
        action: 'refund.returned_to_stock',
        entityId: refundId,
        after: { order_id: orderId, units: goods.reduce((n, l) => n + Number(l.quantity), 0) },
        ...by,
      });
      return { moved: true };
    });
  }
}
