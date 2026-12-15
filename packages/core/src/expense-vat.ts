import { divHalfUp, pence, type Pence } from './money.ts';

/**
 * Expense VAT (EXP-1, ADR-102 2). The amount is typed with or without VAT, the rate is in basis
 * points, and gross = net + VAT exactly. The only rounding is half up, once, on the VAT (FIN-1).
 */
export type VatBasis = 'inclusive' | 'exclusive';

export interface ExpenseAmounts {
  net: Pence;
  vat: Pence;
  gross: Pence;
  rateBp: number;
  /** The VAT was typed to match the invoice and differs from the calculated amount. */
  vatEdited: boolean;
}

/** VAT on an amount: from the gross when inclusive, on the net when exclusive. */
export function calculatedVat(basis: VatBasis, amount: Pence, rateBp: number): Pence {
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10_000) {
    throw new RangeError('a VAT rate is 0 to 10000 basis points');
  }
  if (amount < 0n) throw new RangeError('an expense amount is never negative');
  const rate = BigInt(rateBp);
  return pence(divHalfUp(amount * rate, basis === 'inclusive' ? 10_000n + rate : 10_000n));
}

/** The side that was typed stays as typed; an edited VAT moves the other side. */
export function expenseAmounts(input: {
  basis: VatBasis;
  /** The gross when inclusive, the net when exclusive. */
  amount: Pence;
  rateBp: number;
  /** The VAT on the invoice, when it was typed. */
  vat?: Pence | null;
}): ExpenseAmounts {
  const { basis, amount, rateBp } = input;
  const calculated = calculatedVat(basis, amount, rateBp);
  const vat = input.vat ?? calculated;
  if (vat < 0n) throw new RangeError('VAT is never negative');
  if (basis === 'inclusive' && vat > amount) throw new RangeError('VAT is more than the gross');
  const net = basis === 'inclusive' ? pence(amount - vat) : amount;
  return { net, vat, gross: pence(net + vat), rateBp, vatEdited: vat !== calculated };
}
