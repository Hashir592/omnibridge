# T-0902 Return to stock, and the hours for same-buyer groups, end report

S3, 24 Dec 2026. Risk normal (ADR-114 8). Synthetic data only.

## What is done

| IDs | What it does | Tests |
|---|---|---|
| INV-3 | "Return" on a refund, in Returns and refunds and in the order. It asks first and works once: ticked twice, or by two users at once, stock moves once | `packages/db/src/orders.int.test.ts`, `apps/web/src/orders.int.test.ts`, `apps/ui/e2e/orders.spec.ts` |
| INV-3, INV-9 | Refused with a sentence, and nothing moves: shipped by Amazon, not dispatched, a refund that names no goods, a listing without a Master SKU, more than was sold | the same |
| INV-4 | The other channels' listings get the new number | `packages/db/src/orders.int.test.ts` |
| ORD-9 | An admin sets the hours across midnight (0 to 12) in Settings; the next grouping uses them. Audited when they change | `packages/db/src/order-groups.int.test.ts`, `apps/web/src/orders.int.test.ts`, `apps/ui/e2e/settings.spec.ts` |

The mark, the stock movements and the audit row commit together or not at all (`packages/db/src/refund-stock.ts`, migration 0105).

## Choices S3 made, for S1

- **Goods go back to the SKU they left from.** When a listing was mapped to another SKU after the sale, the old rule would have raised the wrong SKU's stock.
- **Never more than was sold.** A channel can refund a one-unit line twice, in two parts. The second one is refused, and its sentence points to a stock adjustment.
- **One line that cannot go back refuses the whole refund.** Nothing moves in part.
- **Ticked again:** the same answer, no second movement and no second audit row. It is not an error.
- **A part shipment (SHP-8)** counts as dispatched for the lines it held.
- A new setting changes the next grouping. It does not regroup at once.
- **A label voided after its goods were put back** gives back only what is still out, so no unit comes back twice.
