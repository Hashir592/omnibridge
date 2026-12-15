import type { Pence } from './money.ts';

export type VatBasis = 'inclusive' | 'exclusive';

export interface ExpenseAmounts {
  net: Pence;
  vat: Pence;
  gross: Pence;
  rateBp: number;
  vatEdited: boolean;
}

export const calculatedVat: (basis: VatBasis, amount: Pence, rateBp: number) => Pence = () => {
  throw new Error('T-1601: not built');
};

export const expenseAmounts: (input: {
  basis: VatBasis;
  amount: Pence;
  rateBp: number;
  vat?: Pence | null;
}) => ExpenseAmounts = () => {
  throw new Error('T-1601: not built');
};
