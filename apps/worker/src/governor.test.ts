import type { RaiseInput } from '@omnibridge/core';
import { AmazonGovernor, type AmazonBucketStore } from '@omnibridge/governor-amazon';
import { EbayGovernor, type EbayBudgetStore } from '@omnibridge/governor-ebay';
import { RateLimited, type CallInput } from '@omnibridge/provider-kit';
import type { SlotLimiter } from '@omnibridge/provider-kit/carrier';
import { describe, expect, it, vi } from 'vitest';
import { createProviderGovernor } from './governor.ts';

const WS = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-0000000000aa';
const call = (provider: CallInput['provider'], api: string): CallInput => ({
  workspaceId: WS,
  channelAccountId: ACCOUNT,
  provider,
  api,
  urgent: false,
});

/** The governors over in-memory stores with the db repositories' contracts. */
function governors(now: Date) {
  const rates: { operation: string; rate: number }[] = [];
  const buckets: AmazonBucketStore = {
    take: () => Promise.resolve({ ok: true }),
    setRate: (_c, input) => {
      rates.push({ operation: input.operation, rate: input.rate });
      return Promise.resolve();
    },
  };
  const calls = new Map<string, number>();
  const budget: EbayBudgetStore = {
    reserve: (_c, input) => {
      const key = `${input.api}|${input.day}`;
      const used = (calls.get(key) ?? 0) + input.n;
      calls.set(key, used);
      return Promise.resolve({ reserved: true, calls: used, cap: input.cap });
    },
    reserveApp: () => Promise.resolve(true),
  };
  let held = 0;
  let peak = 0;
  const limiter: SlotLimiter = {
    acquire: (_c, _s, cap) => {
      if (held >= cap) return Promise.resolve(false);
      held += 1;
      peak = Math.max(peak, held);
      return Promise.resolve(true);
    },
    release: () => {
      held -= 1;
      return Promise.resolve();
    },
  };
  const raised: RaiseInput[] = [];
  const governor = createProviderGovernor({
    amazon: new AmazonGovernor(buckets, () => now),
    ebay: new EbayGovernor(budget, { 'sell.inventory': 10 }, () => now),
    limiter,
    notifier: {
      raisePlatform: (_c, input) => {
        raised.push(input);
        return Promise.resolve({
          id: 'p',
          version: 1,
          created: true,
          escalated: false,
          reopened: false,
        });
      },
    },
    now: () => now,
  });
  return { governor, rates, raised, peak: () => peak };
}

describe('the worker governor (RL-1, RL-2, RL-4, EBAY-8)', () => {
  it('[RL-1] an Amazon 429 carrying x-amzn-RateLimit-Limit teaches the seller bucket that rate', async () => {
    const g = governors(new Date('2026-11-21T12:00:00.000Z'));
    let n = 0;
    const result = await g.governor.run(call('amazon', 'listings.patchListingsItem'), () => {
      n += 1;
      return n === 1
        ? Promise.reject(new RateLimited('amazon', { limitPerSecond: 2 }))
        : Promise.resolve('ok');
    });
    expect(result).toBe('ok');
    expect(g.rates).toEqual([{ operation: 'listings.patchListingsItem', rate: 2 }]);
  });

  it('[RL-1][AMZ-9] in a 429 storm no call passes the seller bucket: each retry takes a token, and an empty bucket stops them', async () => {
    let tokens = 3;
    const store: AmazonBucketStore = {
      take: () => {
        if (tokens === 0) return Promise.resolve({ ok: false, waitMs: 30_000 });
        tokens -= 1;
        return Promise.resolve({ ok: true });
      },
      setRate: () => Promise.resolve(),
    };
    const now = new Date('2026-12-19T12:00:00.000Z');
    const amazon = new AmazonGovernor(store, () => now);
    const g = createProviderGovernor({
      amazon,
      ebay: new EbayGovernor(
        {
          reserve: () => Promise.reject(new Error('not eBay')),
          reserveApp: () => Promise.reject(new Error('not eBay')),
        },
        {},
      ),
      limiter: { acquire: () => Promise.reject(new Error('no')), release: () => Promise.resolve() },
      notifier: { raisePlatform: () => Promise.reject(new Error('no')) },
      now: () => now,
    });
    const input = call('amazon', 'orders.searchOrders');
    const admit = async () => {
      const decision = await g.admit(input);
      if (!decision.ok) throw new Error(`held until ${decision.retryAt.toISOString()}`);
    };
    // No waiting in the test: full jitter with a random of 0 waits 0 ms.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    let sent = 0;
    try {
      await admit();
      await expect(
        g.run(
          input,
          () => {
            sent += 1;
            return Promise.reject(new RateLimited('amazon', {}));
          },
          { beforeRetry: admit },
        ),
      ).rejects.toThrow('held until 2026-12-19T12:00:30.000Z');
    } finally {
      random.mockRestore();
    }
    expect(sent).toBe(3);
    expect(tokens).toBe(0);
  });

  it('[AMZ-9] after 8 rate-limited attempts the work is requeued as a provider rate limit, which the outbound path and the sync know', async () => {
    const g = governors(new Date('2026-12-19T12:00:00.000Z'));
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    let calls = 0;
    try {
      const err = await g.governor
        .run(call('amazon', 'orders.searchOrders'), () => {
          calls += 1;
          return Promise.reject(new RateLimited('amazon', {}));
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RateLimited);
      expect(err).toMatchObject({ provider: 'amazon', retryAfterMs: 60_000 });
    } finally {
      random.mockRestore();
    }
    expect(calls).toBe(8);
  });

  it("[EBAY-8] the 80% notice is keyed by eBay's US Pacific day, once", async () => {
    // 07:00 UTC on 21 Nov is still 20 Nov in California.
    const g = governors(new Date('2026-11-21T07:00:00.000Z'));
    for (let i = 0; i < 9; i += 1) await g.governor.admit(call('ebay', 'sell.inventory'));
    expect(g.raised).toHaveLength(1);
    expect(g.raised[0]?.record).toEqual({ kind: 'ebay_api_sell_inventory', id: '2026-11-20' });
  });

  it('[RL-4] website calls run inside the account cap of 4', async () => {
    const g = governors(new Date('2026-11-21T12:00:00.000Z'));
    const releases: (() => void)[] = [];
    const runs = Array.from({ length: 6 }, () =>
      g.governor.run(
        call('website', 'api.stock'),
        () => new Promise<void>((resolve) => releases.push(resolve)),
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(releases).toHaveLength(4);
    while (releases.length > 0) {
      releases.shift()?.();
      await new Promise((r) => setTimeout(r, 150));
    }
    await Promise.all(runs);
    expect(g.peak()).toBe(4);
  });
});
