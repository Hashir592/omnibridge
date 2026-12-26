import { allocateLargestRemainder } from './allocate.ts';
import { pence } from './money.ts';

export interface RefundOnLines {
  id: string;
  amount: bigint;
  /** What the channel says each line got back; empty when it names none. */
  named: readonly { line: string; amount: bigint }[];
}

const total = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);
const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * What each line of an order got back with each refund, in pence with VAT (PRF-3, ADR-120): what
 * the refund names, never more than the line still has, and the rest over what every line still
 * has, as `computeRefundVat` does for the VAT groups. `refunds` are all of the order, oldest first.
 * What goes above the order's total is on no line. A refund of which no line has anything left goes
 * by the amounts it names, so that it still lands where it belongs.
 */
export function refundLines(
  lines: readonly { id: string; paid: bigint }[],
  refunds: readonly RefundOnLines[],
): Map<string, bigint[]> {
  const left = lines.map((l) => (l.paid > 0n ? l.paid : 0n));
  const out = new Map<string, bigint[]>();
  for (const refund of refunds) {
    let named: bigint[] = lines.map((l) =>
      total(refund.named.filter((n) => n.line === l.id).map((n) => n.amount)),
    );
    if (total(named) > refund.amount) named = allocateLargestRemainder(pence(refund.amount), named);
    const got = named.map((amount, i) => least(amount, left[i] ?? 0n));
    const free = got.map((amount, i) => (left[i] ?? 0n) - amount);
    const rest = least(refund.amount - total(got), total(free));
    if (rest > 0n) {
      allocateLargestRemainder(rest, free).forEach((more, i) => {
        got[i] = (got[i] ?? 0n) + more;
      });
    }
    got.forEach((amount, i) => {
      left[i] = (left[i] ?? 0n) - amount;
    });
    out.set(refund.id, total(got) === 0n ? named : got);
  }
  return out;
}
