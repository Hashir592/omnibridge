/**
 * Seeded sales of each demo channel account by day (T-0305), which the mock of the Sales & Profit
 * routes (profitApi.ts) sums, so every period and breakdown adds up.
 */
import { DAY, rng } from './random.ts';
import type { Channel } from './types.ts';

export interface ProfitFigures {
  orders: number;
  units: number;
  grossPence: number;
  refundsPence: number;
  outputVatPence: number;
  /** Channel fees net of reclaimable VAT. */
  feesPence: number;
  adSpendPence: number;
  cogsPence: number;
  labelPence: number;
  /** PRF-2: (gross − refunds) − output VAT − fees − ad spend − COGS − labels. */
  contributionPence: number;
}

const FEE_RATE: Record<Channel, number> = { amazon: 0.153, ebay: 0.128, website: 0.021 };
const BASE_ORDERS: Record<string, number> = { ca_1: 46, ca_2: 21, ca_3: 33, ca_4: 9, ca_5: 14 };

/** One account's figures on one day; the contract's mock (profitApi.ts) sums the same days. */
export function accountDay(accountId: string, channel: Channel, daysAgo: number): ProfitFigures {
  const r = rng(Number(accountId.slice(3)) * 100_003 + daysAgo * 7919 + 13);
  const date = new Date(Date.now() - daysAgo * DAY);
  const weekday = date.getUTCDay();
  const season = 1 + 0.18 * Math.sin((daysAgo / 365) * 2 * Math.PI + 1.2) - daysAgo * 0.0004;
  const weekend = weekday === 0 || weekday === 6 ? 0.82 : 1.04;
  // Today is part way through (the dashboard fixes its "as of" time).
  const share = daysAgo === 0 ? Math.min(1, new Date().getUTCHours() / 24 + 0.05) : 1;
  const orders = Math.round(
    (BASE_ORDERS[accountId] ?? 10) * season * weekend * (0.85 + r.next() * 0.3) * share,
  );
  const units = Math.round(orders * (1.2 + r.next() * 0.25));
  const grossPence = orders * r.int(1650, 2950);
  const refundsPence = Math.round(grossPence * (0.015 + r.next() * 0.03));
  const outputVatPence = Math.round((grossPence - refundsPence) * 0.152);
  const feesPence = Math.round(grossPence * FEE_RATE[channel]);
  const adSpendPence =
    channel === 'amazon' ? Math.round(grossPence * (0.045 + r.next() * 0.03)) : 0;
  const cogsPence = Math.round(grossPence * (0.29 + r.next() * 0.05));
  const labelPence = Math.round(orders * (channel === 'amazon' ? 0.8 : 1) * r.int(265, 345));
  return finish({
    orders,
    units,
    grossPence,
    refundsPence,
    outputVatPence,
    feesPence,
    adSpendPence,
    cogsPence,
    labelPence,
    contributionPence: 0,
  });
}

function finish(f: ProfitFigures): ProfitFigures {
  return {
    ...f,
    contributionPence:
      f.grossPence -
      f.refundsPence -
      f.outputVatPence -
      f.feesPence -
      f.adSpendPence -
      f.cogsPence -
      f.labelPence,
  };
}

export const CLUSTERS = [
  { id: 'cl_1', name: 'Amazon accounts', accounts: ['ca_1', 'ca_3'] },
  { id: 'cl_2', name: 'Marketplaces other than Amazon', accounts: ['ca_2', 'ca_5'] },
  { id: 'cl_3', name: 'Own website', accounts: ['ca_4'] },
];
