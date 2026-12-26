/**
 * Amazon's money (FEE-1, FEE-4): Finances 2024-06-19 listTransactions for the rows and Finances v0
 * listFinancialEventGroups for the payouts, read-only. The seller's bank account ending and the
 * free-text descriptions are not among the fields the parsers name, so they are never kept (FIN-4).
 * A deferred transaction is money Amazon still holds back: it is stored once Amazon releases it.
 * [Verify in testing]: Amazon's model does not list its transaction and breakdown types, so the
 * words below come from its older API; an unknown one is an unknown fee, which claims no VAT.
 */
import {
  defineParser,
  financeTransaction,
  GbpNumber,
  parseEach,
  type FinanceKind,
  type FinancePage,
  type FinancePayout,
  type FinanceTransaction,
} from '@omnibridge/provider-kit';
import { z } from 'zod';

const At = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const Code = z.string().regex(/^[A-Za-z][A-Za-z0-9 _-]{0,79}$/);
/** An ID, never words: with white space or an @ it could be a name or an address (DP-5). */
const Ref = z.string().regex(/^[^\s@]{1,200}$/);
/** The two related IDs that are stored; the others are not looked at. */
const STORED_IDS = ['ORDER_ID', 'FINANCIAL_EVENT_GROUP_ID'];
const Money = z
  .object({ currencyCode: z.literal('GBP'), currencyAmount: GbpNumber })
  .transform((m) => m.currencyAmount);

interface Breakdown {
  breakdownType: string;
  breakdownAmount: number;
  breakdowns?: Breakdown[] | null | undefined;
}
const BreakdownSchema: z.ZodType<Breakdown> = z.object({
  breakdownType: Code,
  breakdownAmount: Money,
  get breakdowns() {
    return z.array(BreakdownSchema).nullish();
  },
});

const TransactionV1 = defineParser(
  'amazon',
  'finance_transaction',
  1,
  z.object({
    transactionId: Ref,
    transactionType: Code,
    postedDate: At,
    totalAmount: Money,
    relatedIdentifiers: z
      .array(
        z
          .object({
            relatedIdentifierName: z.string().max(100),
            relatedIdentifierValue: z.string().max(200),
          })
          .refine(
            (r) =>
              !STORED_IDS.includes(r.relatedIdentifierName) ||
              Ref.safeParse(r.relatedIdentifierValue).success,
          ),
      )
      .nullish(),
    breakdowns: z.array(BreakdownSchema).nullish(),
  }),
);

const TransactionsV1 = defineParser(
  'amazon',
  'finance_page',
  1,
  z.object({
    payload: z.object({
      nextToken: z.string().min(1).nullish(),
      transactions: z.array(z.unknown()).nullish(),
    }),
  }),
);

/** The branches of a transaction's breakdown that hold what Amazon charges. */
const FEE_BRANCH = /^(Expenses|AmazonFees|Fees)$/i;
/** The parts of one fee, as opposed to fees of their own. */
const FEE_VAT = /^(Tax|VAT)$/i;
const FEE_PART = /^(Base|Principal|Discount|Promotion|Tax|VAT)$/i;

/** Every fee of the breakdown, down to the one Amazon names, with its VAT when Amazon gives it. */
function feesOf(
  nodes: readonly Breakdown[],
  inside = false,
): { code: string; amount: number; vat: number | null }[] {
  return nodes.flatMap((node) => {
    const parts = node.breakdowns ?? [];
    const branch = FEE_BRANCH.test(node.breakdownType);
    if (!inside && !branch) return feesOf(parts);
    if (!branch && parts.every((p) => FEE_PART.test(p.breakdownType))) {
      const vat = parts.filter((p) => FEE_VAT.test(p.breakdownType));
      return [
        {
          code: node.breakdownType,
          amount: node.breakdownAmount,
          vat: vat.length === 0 ? null : vat.reduce((sum, p) => sum + p.breakdownAmount, 0),
        },
      ];
    }
    const below = feesOf(parts, true);
    // What the parts leave out stays under this node's own word.
    const left = node.breakdownAmount - below.reduce((sum, f) => sum + f.amount, 0);
    return left === 0 ? below : [...below, { code: node.breakdownType, amount: left, vat: null }];
  });
}

/** What the rest of a transaction is, after its fees. */
function kindOf(type: string): FinanceKind {
  if (/reserve/i.test(type)) return 'reserve';
  if (/refund|chargeback|guarantee|a-?to-?z/i.test(type)) return 'refund';
  if (/fee|ads|subscription|service/i.test(type)) return 'fee';
  if (/^(shipment|order|sale)/i.test(type)) return 'sale';
  return 'other';
}

/** The money going to the bank: the payout itself, never one of its rows. */
const isPayout = (type: string) => /^(transfer|disbursement)$/i.test(type);

/** Still held back by Amazon. Amazon's own example writes the status in another case. */
const isDeferred = (raw: unknown): boolean =>
  z.object({ transactionStatus: z.string().regex(/^deferred$/i) }).safeParse(raw).success;

export function parseAmazonTransactions(body: unknown): FinancePage<FinanceTransaction> {
  const { payload } = TransactionsV1.parse(body);
  const given = (payload.transactions ?? []).filter((raw) => !isDeferred(raw));
  const { items, setAside } = parseEach(TransactionV1, given, {
    id: { field: 'transactionId', max: 200 },
    linesField: '',
  });
  return {
    items: items.flatMap((t) => {
      if (isPayout(t.transactionType)) return [];
      const related = (name: string) =>
        t.relatedIdentifiers?.find((r) => r.relatedIdentifierName === name)
          ?.relatedIdentifierValue ?? null;
      const transaction = financeTransaction(
        {
          transactionRef: t.transactionId,
          orderRef: related('ORDER_ID'),
          payoutRef: related('FINANCIAL_EVENT_GROUP_ID'),
          postedAt: t.postedDate,
        },
        t.totalAmount,
        feesOf(t.breakdowns ?? []),
        { kind: kindOf(t.transactionType), code: t.transactionType },
      );
      return transaction.parts.length === 0 ? [] : [transaction];
    }),
    next: payload.nextToken ?? undefined,
    setAside,
  };
}

const V0Money = z
  .object({ CurrencyCode: z.literal('GBP').nullish(), CurrencyAmount: GbpNumber.nullish() })
  .transform((m) => m.CurrencyAmount ?? 0);

const PayoutV1 = defineParser(
  'amazon',
  'payout',
  1,
  z.object({
    FinancialEventGroupId: Ref,
    ProcessingStatus: z.string().max(100),
    FundTransferStatus: z.string().max(100).nullish(),
    OriginalTotal: V0Money.nullish(),
    BeginningBalance: V0Money.nullish(),
    FundTransferDate: At.nullish(),
    FinancialEventGroupStart: At.nullish(),
    FinancialEventGroupEnd: At.nullish(),
  }),
);

const PayoutsV1 = defineParser(
  'amazon',
  'payout_page',
  1,
  z.object({
    payload: z.object({
      NextToken: z.string().min(1).nullish(),
      FinancialEventGroupList: z.array(z.unknown()).nullish(),
    }),
  }),
);

export function parseAmazonPayouts(body: unknown): FinancePage<FinancePayout> {
  const { payload } = PayoutsV1.parse(body);
  const { items, setAside } = parseEach(PayoutV1, payload.FinancialEventGroupList ?? [], {
    id: { field: 'FinancialEventGroupId', max: 200 },
    linesField: '',
  });
  return {
    items: items.map((p) => {
      const sent = p.FundTransferStatus ?? '';
      const state = /^open$/i.test(p.ProcessingStatus)
        ? 'open'
        : /succe|complete/i.test(sent)
          ? 'paid'
          : /fail|revers|reject/i.test(sent)
            ? 'failed'
            : 'on_its_way';
      return {
        payoutRef: p.FinancialEventGroupId,
        state,
        net: p.OriginalTotal ?? 0,
        opening: p.BeginningBalance ?? 0,
        periodFrom: p.FinancialEventGroupStart ?? null,
        periodTo: p.FinancialEventGroupEnd ?? null,
        paidAt: state === 'paid' ? (p.FundTransferDate ?? null) : null,
      };
    }),
    next: payload.NextToken ?? undefined,
    setAside,
  };
}
