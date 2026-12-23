import type { SetAside } from './adapters.ts';

/*
 * What a channel's money rows look like to OmniBridge (FEE-1, FEE-4, ADR-112 2 and 3), whichever
 * channel they come from. IDs, codes, amounts and times only: a buyer's name, a memo and bank
 * details have no field here, so a parser cannot pass them on (FIN-4).
 */

export type FinanceKind = 'sale' | 'refund' | 'fee' | 'reserve' | 'other';

export interface FinanceEntry {
  /** The channel's transaction, unique within the account. */
  readonly transactionRef: string;
  /** Which part of it: the kind, the code and the order line. The same at every read. */
  readonly line: string;
  readonly kind: FinanceKind;
  /** The channel's word for a fee, or for the transaction. */
  readonly code: string;
  /** Pence, with the sign it has in the payout: money to the seller is positive. */
  readonly amount: number;
  /** The VAT inside `amount` when the channel gives it, with the same sign; else null. */
  readonly vat: number | null;
  readonly orderRef: string | null;
  readonly payoutRef: string | null;
  readonly postedAt: Date;
}

export type FinancePayoutState = 'open' | 'on_its_way' | 'paid' | 'failed';

export interface FinancePayout {
  readonly payoutRef: string;
  readonly state: FinancePayoutState;
  /** Pence paid out; negative when the channel charged the seller. */
  readonly net: number;
  /** Carried over from the payout before it (Amazon), part of `net`. */
  readonly opening: number;
  readonly periodFrom: Date | null;
  readonly periodTo: Date | null;
  readonly paidAt: Date | null;
}

export interface FinancePage<T> {
  readonly items: readonly T[];
  /** Opaque, for the next page of the same question; undefined on the last. */
  readonly next: string | undefined;
  /** What could not be read or is not in pounds: counted in a notice, never dropped in silence. */
  readonly setAside: readonly SetAside[];
  /** How many there are in all, when the channel says so. */
  readonly total?: number;
}

/**
 * One transaction as rows that add up to its amount to the penny: its fees, one per code and order
 * line, and the rest as `rest` (nothing when nothing is left).
 */
export function financeEntries(
  transaction: Pick<FinanceEntry, 'transactionRef' | 'orderRef' | 'payoutRef' | 'postedAt'>,
  amount: number,
  fees: readonly { code: string; item?: string; amount: number; vat: number | null }[],
  rest: { kind: FinanceKind; code: string; vat?: number | null },
): FinanceEntry[] {
  const { transactionRef, orderRef, payoutRef, postedAt } = transaction;
  const base = { transactionRef, orderRef, payoutRef, postedAt };
  const rows = new Map<string, FinanceEntry>();
  const add = (
    kind: FinanceKind,
    code: string,
    item: string | undefined,
    of: { amount: number; vat: number | null },
  ) => {
    const line = [kind, code, ...(item === undefined ? [] : [item])].join(':');
    const before = rows.get(line);
    const vat =
      before === undefined
        ? of.vat
        : before.vat === null || of.vat === null
          ? null
          : before.vat + of.vat;
    rows.set(line, { ...base, line, kind, code, amount: (before?.amount ?? 0) + of.amount, vat });
  };
  for (const f of fees) add('fee', f.code, f.item, f);
  const left = amount - fees.reduce((sum, f) => sum + f.amount, 0);
  if (left !== 0) add(rest.kind, rest.code, undefined, { amount: left, vat: rest.vat ?? null });
  return [...rows.values()].filter((r) => r.amount !== 0 || (r.vat ?? 0) !== 0);
}
