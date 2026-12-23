import { UK_STANDARD_VAT_BP } from './channel-fees.ts';
import { divHalfUp, pence, type Pence } from './money.ts';

/*
 * Transfers between companies (ICT-1, ICT-2, ADR-112 6). Lines are net amounts; VAT is rounded half
 * up once per rate group, as VAT-3 does for sales. An internal line has no VAT effect at all.
 */

export const TRANSFER_VAT = ['standard', 'zero', 'internal'] as const;
export type TransferVat = (typeof TRANSFER_VAT)[number];

export interface TransferLineInput {
  net: Pence;
  vat: TransferVat;
}

export interface TransferGroup {
  treatment: TransferVat;
  net: Pence;
  vat: Pence;
}

export interface TransferTotals {
  /** One per treatment that is used, in the order of `TRANSFER_VAT`. */
  groups: TransferGroup[];
  net: Pence;
  vat: Pence;
  gross: Pence;
}

export function transferTotals(lines: readonly TransferLineInput[]): TransferTotals {
  if (lines.length === 0) throw new RangeError('a transfer has at least one line');
  if (lines.some((l) => l.net <= 0n)) throw new RangeError('a transfer line is more than nothing');
  const groups = TRANSFER_VAT.flatMap((treatment) => {
    const mine = lines.filter((l) => l.vat === treatment);
    if (mine.length === 0) return [];
    const net = pence(mine.reduce((sum, l) => sum + l.net, 0n));
    const vat =
      treatment === 'standard' ? divHalfUp(net * BigInt(UK_STANDARD_VAT_BP), 10_000n) : 0n;
    return [{ treatment, net, vat: pence(vat) }];
  });
  const sum = (of: (g: TransferGroup) => bigint) => groups.reduce((a, g) => a + of(g), 0n);
  const net = sum((g) => g.net);
  const vat = sum((g) => g.vat);
  return { groups, net: pence(net), vat: pence(vat), gross: pence(net + vat) };
}

/** The number on a transfer's PDF: one series per workspace. */
export function transferReference(number: number): string {
  return `ICT-${String(number).padStart(5, '0')}`;
}
