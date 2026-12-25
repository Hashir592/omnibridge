import { divHalfUp } from './money.ts';
import { addDays } from './recurrence.ts';
import { monthEnd, monthStart, rangeBefore, type DayRange } from './vat-periods.ts';

/*
 * Sales & Profit (T-2001: PRF-1 to PRF-3, PRF-6, ADR-115 8): its periods, what the P&L's rows make
 * together, and the profit card of one order (client changes C4). Whole pence.
 */

export type ProfitPreset =
  | 'today'
  | 'yesterday'
  | 'last_7_days'
  | 'last_30_days'
  | 'this_month'
  | 'last_month'
  | 'this_quarter';
export type ProfitCompare = 'previous' | 'last_year';

/** PRF-3, seen from the London day `today`. */
export function profitRange(period: ProfitPreset, today: string): DayRange {
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const day = addDays(today, -1);
      return { from: day, to: day };
    }
    case 'last_7_days':
      return { from: addDays(today, -6), to: today };
    case 'last_30_days':
      return { from: addDays(today, -29), to: today };
    case 'this_month':
      return { from: monthStart(today), to: today };
    case 'last_month':
      return { from: monthStart(today, -1), to: monthEnd(today, -1) };
    case 'this_quarter':
      return { from: monthStart(today, -((Number(today.slice(5, 7)) - 1) % 3)), to: today };
  }
}

/** The same date a year before. A leap day has none: the day before it. */
function yearBefore(day: string): string {
  const last = monthEnd(day, -12);
  const same = `${last.slice(0, 8)}${day.slice(8)}`;
  return same > last ? last : same;
}

export function comparedRange(range: DayRange, compare: ProfitCompare): DayRange {
  return compare === 'previous'
    ? rangeBefore(range)
    : { from: yearBefore(range.from), to: yearBefore(range.to) };
}

/** `net` is without VAT, as in the P&L. */
export interface NetVat {
  net: bigint;
  vat: bigint;
}

/** Sums of P&L rows: refunds are negative, a cost is positive. */
export interface ProfitSums {
  sales: NetVat;
  refunds: NetVat;
  fees: bigint;
  cogs: bigint;
  labels: bigint;
  /** Null: no Ads account. It takes nothing off the profit, and is never shown as 0. */
  adSpend: bigint | null;
}

export interface ProfitMoney {
  /** With VAT, but not the VAT a marketplace accounts for (FIN-5). */
  grossSales: bigint;
  /** Positive. */
  refunds: bigint;
  outputVat: bigint;
  channelFees: bigint;
  adSpend: bigint | null;
  cogs: bigint;
  labelCost: bigint;
  contributionProfit: bigint;
  marginBp: number | null;
}

/** PRF-2 */
export function profitMoney(sums: ProfitSums): ProfitMoney {
  const { sales, refunds, fees, cogs, labels, adSpend } = sums;
  const kept = sales.net + refunds.net;
  const contributionProfit = kept - fees - (adSpend ?? 0n) - cogs - labels;
  return {
    grossSales: sales.net + sales.vat,
    refunds: -(refunds.net + refunds.vat),
    outputVat: sales.vat + refunds.vat,
    channelFees: fees,
    adSpend,
    cogs,
    labelCost: labels,
    contributionProfit,
    marginBp: marginBp(contributionProfit, kept),
  };
}

/** C4: the profit as a share of sales less refunds, both without VAT. Null when nothing was kept. */
export function marginBp(profit: bigint, netSales: bigint): number | null {
  if (netSales <= 0n) return null;
  const size = divHalfUp((profit < 0n ? -profit : profit) * 10_000n, netSales);
  return Number(profit < 0n ? -size : size);
}

// ---- One order (PRF-6, C4) -----------------------------------------------------------------------

/** A cost without VAT and the rate of the VAT that was paid on top of it. */
export interface CostAtRate {
  cost: bigint;
  rateBp: number;
}

export interface OrderProfitInput {
  /** Less refunds. No VAT where the marketplace accounts for it. */
  sales: NetVat;
  /** Null: the channel has not sent them yet. */
  fees: NetVat | null;
  /** The order's share of each label. Empty: none with a price. */
  labels: readonly CostAtRate[];
  /** The lines' snapshots, less what went back in stock. Empty: no line has a COGS. */
  cogs: readonly CostAtRate[];
}

export interface CardLine {
  exVat: bigint;
  vat: bigint;
  /** exVat + vat */
  incVat: bigint;
}

export interface OrderProfitCard {
  sales: CardLine;
  channelFees: CardLine | null;
  labelCost: CardLine | null;
  cogs: CardLine | null;
  profit: CardLine;
  marginBp: number | null;
}

const cardLine = (exVat: bigint, vat: bigint): CardLine => ({ exVat, vat, incVat: exVat + vat });

/** C4: the VAT of a row is rounded once. */
function costLine(costs: readonly CostAtRate[]): CardLine | null {
  if (costs.length === 0) return null;
  const cost = costs.reduce((sum, c) => sum + c.cost, 0n);
  const vat = costs.reduce((sum, c) => sum + c.cost * BigInt(c.rateBp), 0n);
  return cardLine(-cost, -divHalfUp(vat, 10_000n));
}

/** Costs are negative on the card, so the profit is the sum of its rows in every column. */
export function orderProfitCard(input: OrderProfitInput): OrderProfitCard {
  const sales = cardLine(input.sales.net, input.sales.vat);
  const channelFees = input.fees === null ? null : cardLine(-input.fees.net, -input.fees.vat);
  const labelCost = costLine(input.labels);
  const cogs = costLine(input.cogs);
  const rows = [sales, channelFees, labelCost, cogs].filter((row) => row !== null);
  const profit = cardLine(
    rows.reduce((sum, row) => sum + row.exVat, 0n),
    rows.reduce((sum, row) => sum + row.vat, 0n),
  );
  return {
    sales,
    channelFees,
    labelCost,
    cogs,
    profit,
    marginBp: marginBp(profit.exVat, sales.exVat),
  };
}
