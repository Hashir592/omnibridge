import { describe, expect, it } from 'vitest';
import { getShippingDesk, listAccountStates, listMovements, listOrders } from './index.ts';
import { MovementSchema } from './routes/stock.ts';
import { OrderGroupRefSchema } from './routes/orders.ts';

/* T-2104 a to c and T-2103: what the screens of T-0340 read. */

const ID = '00000000-0000-4000-8000-000000000001';

describe('the contract of the server gaps (ADR-121)', () => {
  it('[SAFE-2][EBAY-10] every signed-in user may read the account states, whatever tabs they have', () => {
    expect(listAccountStates).toMatchObject({
      auth: 'session',
      tab: 'none',
      adminOnly: false,
      companyScoped: true,
    });
  });

  it("[ORD-9] a group on a row carries the group's warnings, and a list can show one group whole", () => {
    const group = { id: ID, size: 2, position: 1, hidden: 0 };
    expect(OrderGroupRefSchema.safeParse(group).success).toBe(false);
    const warned = { ...group, warnings: ['different_ship_by'], earliest_ship_by: null };
    expect(OrderGroupRefSchema.parse(warned)).toEqual(warned);
    for (const route of [listOrders, getShippingDesk]) {
      expect(route.query.safeParse({ group_id: ID }).success).toBe(true);
      expect(route.query.safeParse({ group_id: 'x' }).success).toBe(false);
    }
  });

  it('[INV-5] a movement names the listings that failed, with a reason a screen can word', () => {
    expect(listMovements.responses[200]).toBeDefined();
    const problem = {
      listing_id: ID,
      provider: 'ebay',
      channel_account_id: ID,
      channel_account_name: null,
      external_sku: 'MUG-1',
      reason: 'refused',
      code: 'ebay.25002',
    };
    const pushes = MovementSchema.shape.pushes;
    const counts = { pending: 0, sent: 0, held: 0, failed: 1 };
    expect(pushes.safeParse(counts).success).toBe(false);
    expect(pushes.parse({ ...counts, problems: [problem] }).problems).toEqual([problem]);
    expect(
      pushes.safeParse({ ...counts, problems: [{ ...problem, reason: 'HTTP 500' }] }).success,
    ).toBe(false);
  });
});
