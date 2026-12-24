import type { RaiseInput, TenantContext } from '@omnibridge/core';
import type { ForecastRow } from '@omnibridge/db';
import type { RunningJob } from '@omnibridge/queue';
import { beforeEach, describe, expect, it } from 'vitest';
import { forecastDailyHandler, sweepForecasts } from './forecast.ts';

const ctx: TenantContext = { workspaceId: 'w', companyIds: [] };

describe('the low-stock notices (T-2002)', () => {
  let low: string[] = [];
  let open = new Set<string>();
  let did: string[] = [];
  const run = () =>
    forecastDailyHandler({
      forecast: {
        list: () =>
          Promise.resolve(
            ['a', 'b', 'c'].map((skuId) => ({ skuId, low: low.includes(skuId) }) as ForecastRow),
          ),
      },
      notifications: {
        openRecordIds: (_ctx, type, kind) =>
          Promise.resolve(type === 'forecast.low_stock' && kind === 'sku' ? [...open] : []),
      },
      notifier: {
        raise: (_ctx, input: RaiseInput) => {
          did.push(`raise ${input.type} ${input.record.kind} ${input.record.id}`);
          open.add(input.record.id);
          return Promise.resolve({} as never);
        },
        resolve: (_ctx, type, record) => {
          did.push(`close ${type} ${record.kind} ${record.id}`);
          return Promise.resolve(open.delete(record.id));
        },
      },
    })({ ctx } as RunningJob<Record<string, never>>);

  beforeEach(() => {
    [low, open, did] = [[], new Set(), []];
  });

  it('[FC-2][NTF-5] one notice per low SKU, once, and closed when the cover is back', async () => {
    low = ['a', 'b'];
    expect(await run()).toEqual({ raised: 2, closed: 0 });
    expect(await run()).toEqual({ raised: 0, closed: 0 });
    low = ['b', 'c'];
    expect(await run()).toEqual({ raised: 1, closed: 1 });
    expect(did).toEqual([
      'raise forecast.low_stock sku a',
      'raise forecast.low_stock sku b',
      'raise forecast.low_stock sku c',
      'close forecast.low_stock sku a',
    ]);
  });

  it('[FC-2] a SKU that is no longer in the list closes its notice', async () => {
    open.add('gone');
    expect(await run()).toEqual({ raised: 0, closed: 1 });
    expect(did).toEqual(['close forecast.low_stock sku gone']);
  });

  it('[FC-2] the sweep sends one job per workspace and London day', async () => {
    const sent: string[] = [];
    const queue = {
      send: (def: { type: string }, input: { ctx: TenantContext; idempotencyKey: string }) => {
        sent.push(`${def.type} ${input.ctx.workspaceId} ${input.idempotencyKey}`);
        return Promise.resolve({ id: 'x', created: true });
      },
    };
    const directory = { listIds: () => Promise.resolve(['w1', 'w2']) };
    // 23:30 UTC in summer is the next day in London.
    expect(
      await sweepForecasts({
        directory,
        queue: queue as never,
        now: new Date('2027-06-30T23:30:00Z'),
      }),
    ).toBe(2);
    expect(sent).toEqual([
      'forecast.daily w1 forecast.daily:2027-07-01',
      'forecast.daily w2 forecast.daily:2027-07-01',
    ]);
  });
});
