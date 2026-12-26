import { describe, expect, it } from 'vitest';
import { refundLines, type RefundOnLines } from './refund-lines.ts';

const lines = [
  { id: 'A', paid: 12_000n },
  { id: 'B', paid: 6_000n },
];
const refund = (id: string, amount: bigint, named: Record<string, bigint> = {}): RefundOnLines => ({
  id,
  amount,
  named: Object.entries(named).map(([line, of]) => ({ line, amount: of })),
});
const got = (...refunds: RefundOnLines[]) => [...refundLines(lines, refunds).values()];

describe('what a refund gives back on each line (ADR-120)', () => {
  it('[PRF-3] the named lines first, the rest over what every line still has', () => {
    expect(got(refund('1', 18_000n, { A: 12_000n }))).toEqual([[12_000n, 6_000n]]);
    expect(got(refund('1', 6_000n, { A: 3_000n }))).toEqual([[3_000n + 1_800n, 1_200n]]);
    expect(got(refund('1', 900n))).toEqual([[600n, 300n]]);
  });

  it('[PRF-3] a line never gets back more than it still has after earlier refunds', () => {
    expect(got(refund('1', 10_000n, { A: 10_000n }), refund('2', 5_000n, { A: 5_000n }))).toEqual([
      [10_000n, 0n],
      [2_000n, 3_000n],
    ]);
  });

  it('[PRF-3] names above the refund are scaled down to it, to the penny', () => {
    expect(got(refund('1', 101n, { A: 300n, B: 300n }))).toEqual([[51n, 50n]]);
  });

  it('[PRF-3] what goes above the order is on no line; with nothing left the names decide', () => {
    const [first, second, third] = got(
      refund('1', 20_000n, { B: 6_000n }),
      refund('2', 500n, { B: 400n }),
      refund('3', 500n),
    );
    expect(first).toEqual([12_000n, 6_000n]);
    expect(second).toEqual([0n, 400n]);
    expect(third).toEqual([0n, 0n]);
  });

  it('[PRF-3] a name of a line that is not there any more goes with the rest', () => {
    expect(got(refund('1', 900n, { gone: 900n }))).toEqual([[600n, 300n]]);
    expect([...refundLines([], [refund('1', 900n)]).values()]).toEqual([[]]);
  });
});
