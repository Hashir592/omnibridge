import type { TenantContext } from '@omnibridge/core';
import { describe, expect, it } from 'vitest';
import {
  capsFromRates,
  EBAY_DAILY_CAPS,
  EBAY_THRESHOLDS,
  EbayGovernor,
  type EbayBudgetStore,
} from './budget.ts';

const ctx: TenantContext = { workspaceId: '00000000-0000-4000-8000-000000000001', companyIds: [] };
const ACCOUNT = '00000000-0000-4000-8000-0000000000aa';

/** The store's guarded UPDATE, in memory: calls + n <= cap x percent / 100. */
function memoryStore(): EbayBudgetStore & { calls: Map<string, number> } {
  const calls = new Map<string, number>();
  return {
    calls,
    reserve: (_ctx, input) => {
      const key = `${input.api}|${input.day}`;
      const used = calls.get(key) ?? 0;
      if ((used + input.n) * 100 > input.cap * input.percent) {
        return Promise.resolve({ reserved: false, calls: used, cap: input.cap });
      }
      calls.set(key, used + input.n);
      return Promise.resolve({ reserved: true, calls: used + input.n, cap: input.cap });
    },
    reserveApp: (input) => {
      const key = `${input.api}|${input.day}`;
      const used = calls.get(key) ?? 0;
      if ((used + 1) * 100 > input.cap * 95) return Promise.resolve(false);
      calls.set(key, used + 1);
      return Promise.resolve(true);
    },
  };
}

describe('eBay governor (RL-2, EBAY-8)', () => {
  it('[RL-2][EBAY-8] a call the app makes for itself counts in the same budget', async () => {
    const store = memoryStore();
    const governor = new EbayGovernor(
      store,
      { 'developer.key_management': 4 },
      () => new Date('2026-12-24T12:00:00.000Z'),
    );
    const got: boolean[] = [];
    for (let i = 0; i < 5; i += 1) got.push(await governor.reserveApp('developer.key_management'));
    expect(got).toEqual([true, true, true, false, false]);
    expect(() => governor.reserveApp('unknown.api')).toThrow('no daily cap');
  });

  it('[RL-2] non-urgent work stops at 80% of the daily cap and urgent work at 95%; eBay itself is never reached', async () => {
    expect(EBAY_THRESHOLDS).toEqual({ nonUrgentPercent: 80, hardPercent: 95 });
    const store = memoryStore();
    const governor = new EbayGovernor(
      store,
      { 'sell.inventory': 100 },
      () => new Date('2026-11-21T12:00:00.000Z'),
    );
    const reserve = (urgent: boolean) =>
      governor.reserve(ctx, { channelAccountId: ACCOUNT, api: 'sell.inventory', urgent });
    for (let i = 0; i < 80; i += 1) expect((await reserve(false)).ok).toBe(true);
    const stopped = await reserve(false);
    expect(stopped).toMatchObject({ ok: false, calls: 80, cap: 100 });
    for (let i = 0; i < 15; i += 1) expect((await reserve(true)).ok).toBe(true);
    expect(await reserve(true)).toMatchObject({ ok: false, calls: 95, cap: 100 });
  });

  it('[EBAY-8] the call that crosses 80% says so, once, so one platform notice is raised', async () => {
    const governor = new EbayGovernor(
      memoryStore(),
      { 'sell.inventory': 10 },
      () => new Date('2026-11-21T12:00:00.000Z'),
    );
    const crossed: boolean[] = [];
    for (let i = 0; i < 9; i += 1) {
      const r = await governor.reserve(ctx, {
        channelAccountId: ACCOUNT,
        api: 'sell.inventory',
        urgent: true,
      });
      crossed.push(r.ok && r.crossedNonUrgent);
    }
    expect(crossed).toEqual([false, false, false, false, false, false, false, true, false]);
  });

  it("[RL-2] the day is eBay's US Pacific day; an unknown API is refused rather than sent uncounted", async () => {
    const store = memoryStore();
    // 06:00 UTC on 21 Nov is still 20 Nov in California.
    const governor = new EbayGovernor(
      store,
      EBAY_DAILY_CAPS,
      () => new Date('2026-11-21T06:00:00.000Z'),
    );
    await governor.reserve(ctx, {
      channelAccountId: ACCOUNT,
      api: 'sell.fulfillment',
      urgent: false,
    });
    expect([...store.calls.keys()]).toEqual(['sell.fulfillment|2026-11-20']);
    await expect(
      governor.reserve(ctx, { channelAccountId: ACCOUNT, api: 'trading.revise', urgent: false }),
    ).rejects.toThrow(/no daily cap/);
  });

  it('[EBAY-8][RL-2] F-M15-end-03: a cap is the smallest daily limit of the resources OmniBridge calls; a call it never makes cannot lower it', () => {
    const day = (apiContext: string, apiName: string, resource: string, limit: number) => ({
      apiContext,
      apiName,
      resource,
      limit,
      timeWindowS: 86_400,
    });
    expect(
      capsFromRates([
        day('tradingapi', 'tradingapi', 'ReviseInventoryStatus', 5_000),
        day('tradingapi', 'tradingapi', 'GetMyeBaySelling', 4_000),
        day('tradingapi', 'tradingapi', 'AddFixedPriceItem', 100),
        day('sell', 'fulfillment', 'sell.fulfillment', 100_000),
        day('sell', 'fulfillment', 'sell.fulfillment.order', 80_000),
      ]),
    ).toEqual({ trading: 4_000, 'sell.fulfillment': 80_000 });
    // Names eBay reports that match none OmniBridge knows: every resource counts (the safe side).
    expect(capsFromRates([day('sell', 'inventory', 'sell.inventory.renamed', 900_000)])).toEqual({
      'sell.inventory': 900_000,
    });
  });

  it('[EBAY-1][EBAY-8] the read of the seller’s own ID counts in the budget, under eBay’s own name for it', () => {
    expect(EBAY_DAILY_CAPS['commerce.identity']).toBe(5_000);
    const read = (resource: string, limit: number) => ({
      apiContext: 'commerce',
      apiName: 'identity',
      resource,
      limit,
      timeWindowS: 86_400,
    });
    expect(
      capsFromRates([read('commerce.identity.user', 3_000), read('commerce.identity.other', 10)]),
    ).toEqual({ 'commerce.identity': 3_000 });
  });
});
