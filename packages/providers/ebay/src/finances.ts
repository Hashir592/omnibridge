/**
 * eBay's money (EBAY-6, FEE-1, FEE-4): the Finances API v1, read-only, every call signed
 * (signing.ts). eBay's answer also holds the buyer's username, free-text memos and bank details:
 * the parsers below name only what is stored, so those never leave this file (FIN-4, ADR-112 2).
 * [Verify in testing]: that a sale's `amount` is what is left after its fees, and a refund's is
 * what is taken less the fees given back; and whether a fee holds its VAT.
 */
import {
  AuthFailed,
  defineParser,
  financeTransaction,
  GbpAmount,
  GbpSignedAmount,
  parseEach,
  ProviderRejected,
  type AccessToken,
  type FinanceKind,
  type FinancePage,
  type FinancePayout,
  type FinancePayoutState,
  type FinanceTransaction,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { bearer, ebayJson } from './call.ts';
import type { EbaySigningKey } from './signing.ts';

/** Transactions or payouts of one page: eBay allows 200 payouts and 1,000 transactions. */
export const EBAY_FINANCE_PAGE = 200;
/** eBay pages by position, and advises against going further than this. */
export const EBAY_FINANCE_MAX = 5_000;

const At = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const Code = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/);
/** An ID, never words: with white space or an @ it could be a name or an address (DP-5). */
const Ref = z.string().regex(/^[^\s@]{1,100}$/);

const TransactionV1 = defineParser(
  'ebay',
  'finance_transaction',
  1,
  z.object({
    transactionId: Ref,
    transactionType: Code,
    transactionDate: At,
    bookingEntry: z.enum(['CREDIT', 'DEBIT']),
    amount: GbpAmount,
    feeType: Code.nullish(),
    orderId: Ref.nullish(),
    payoutId: Ref.nullish(),
    totalFeeAmount: GbpSignedAmount.nullish(),
    orderLineItems: z
      .array(
        z.object({
          lineItemId: Ref.nullish(),
          marketplaceFees: z.array(z.object({ feeType: Code, amount: GbpSignedAmount })).nullish(),
        }),
      )
      .nullish(),
    /** Only on a postage label bought on eBay. */
    taxes: z.array(z.object({ amount: GbpAmount })).nullish(),
  }),
);

const PayoutV1 = defineParser(
  'ebay',
  'payout',
  1,
  z.object({
    payoutId: Ref,
    payoutStatus: Code,
    payoutDate: At.nullish(),
    amount: GbpSignedAmount,
  }),
);

const page = (field: 'transactions' | 'payouts') =>
  defineParser(
    'ebay',
    field === 'payouts' ? 'payout_page' : 'finance_page',
    1,
    z.object({ [field]: z.array(z.unknown()).nullish(), total: z.number().int().min(0).nullish() }),
  );
const TransactionsV1 = page('transactions');
const PayoutsV1 = page('payouts');

const KINDS: Readonly<Record<string, FinanceKind>> = {
  SALE: 'sale',
  REFUND: 'refund',
  DISPUTE: 'refund',
  NON_SALE_CHARGE: 'fee',
  SHIPPING_LABEL: 'fee',
};

/** What a fee eBay counts in the total but does not name is called: nobody decided its VAT. */
const UNNAMED_FEE = 'UNNAMED_FEE';

function transactionOf(t: ReturnType<typeof TransactionV1.parse>): FinanceTransaction {
  const sign = t.bookingEntry === 'CREDIT' ? 1 : -1;
  // A sale's fees are taken from it; the fees of a refund come back.
  const fees = (t.orderLineItems ?? []).flatMap((l) =>
    (l.marketplaceFees ?? []).map((f) => ({
      code: f.feeType,
      ...(l.lineItemId == null ? {} : { item: l.lineItemId }),
      amount: -sign * f.amount,
      vat: null,
    })),
  );
  const named = fees.reduce((sum, f) => sum + f.amount, 0);
  const all = t.totalFeeAmount == null ? named : -sign * t.totalFeeAmount;
  const kind = KINDS[t.transactionType] ?? (t.feeType == null ? 'other' : 'fee');
  // Only an order's money has fees taken from it: a charge is the fee itself.
  if ((fees.length > 0 || kind === 'sale' || kind === 'refund') && all !== named)
    fees.push({ code: UNNAMED_FEE, amount: all - named, vat: null });
  return financeTransaction(
    {
      transactionRef: `${t.transactionType}:${t.transactionId}`,
      orderRef: t.orderId ?? null,
      payoutRef: t.payoutId ?? null,
      postedAt: t.transactionDate,
    },
    sign * t.amount,
    fees,
    {
      kind,
      code: t.feeType ?? t.transactionType,
      // eBay names the VAT of a postage label itself.
      vat: t.taxes?.length ? sign * t.taxes.reduce((sum, x) => sum + x.amount, 0) : null,
    },
  );
}

const PAYOUT_STATES: Readonly<Record<string, FinancePayoutState>> = {
  INITIATED: 'on_its_way',
  SUCCEEDED: 'paid',
  RETRYABLE_FAILED: 'failed',
  TERMINAL_FAILED: 'failed',
  REVERSED: 'failed',
};

/** One page of transactions. Those that cannot be read are counted. */
export function parseEbayTransactions(body: unknown): {
  transactions: FinanceTransaction[];
  setAside: FinancePage<never>['setAside'];
  total: number;
  given: number;
} {
  const { transactions, total } = TransactionsV1.parse(body) as {
    transactions?: unknown[] | null;
    total?: number | null;
  };
  const given = transactions ?? [];
  const { items, setAside } = parseEach(TransactionV1, given, {
    id: { field: 'transactionId', max: 100 },
    linesField: '',
  });
  return {
    transactions: items.map(transactionOf).filter((t) => t.parts.length > 0),
    setAside,
    total: total ?? given.length,
    given: given.length,
  };
}

export function parseEbayPayouts(body: unknown): {
  payouts: FinancePayout[];
  setAside: FinancePage<never>['setAside'];
  total: number;
  given: number;
} {
  const { payouts, total } = PayoutsV1.parse(body) as {
    payouts?: unknown[] | null;
    total?: number | null;
  };
  const given = payouts ?? [];
  const { items, setAside } = parseEach(PayoutV1, given, {
    id: { field: 'payoutId', max: 100 },
    linesField: '',
  });
  return {
    payouts: items.map((p) => {
      const state = PAYOUT_STATES[p.payoutStatus] ?? 'on_its_way';
      return {
        payoutRef: p.payoutId,
        state,
        net: p.amount,
        opening: 0,
        periodFrom: null,
        periodTo: null,
        paidAt: state === 'paid' ? (p.payoutDate ?? null) : null,
      };
    }),
    setAside,
    total: total ?? given.length,
    given: given.length,
  };
}

export interface EbayFinancesApi {
  /** Transactions by the time eBay booked them, or all of one payout. Oldest first. */
  financeTransactions(
    access: AccessToken,
    key: EbaySigningKey,
    which: { from: Date; to: Date } | { payoutRef: string },
    page?: string,
  ): Promise<FinancePage<FinanceTransaction>>;
  financePayouts(
    access: AccessToken,
    key: EbaySigningKey,
    which: { from: Date; to: Date },
    page?: string,
  ): Promise<FinancePage<FinancePayout>>;
}

export function ebayFinances(
  http: ProviderHttp,
  options: { pageSize?: number; now?: () => Date } = {},
): EbayFinancesApi {
  const now = options.now ?? (() => new Date());
  const limit = options.pageSize ?? EBAY_FINANCE_PAGE;
  const range = (from: Date, to: Date) => `[${from.toISOString()}..${to.toISOString()}]`;

  async function read(
    access: AccessToken,
    key: EbaySigningKey,
    path: 'transaction' | 'payout',
    query: { filter: string; sort: string },
    offset: number,
  ): Promise<unknown> {
    const url = new URL(`sell/finances/v1/${path}`, http.base('ebay', 'apiz'));
    url.searchParams.set('filter', query.filter);
    url.searchParams.set('sort', query.sort);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    const res = await http.request('ebay', {
      url,
      headers: {
        ...bearer(access),
        ...key.headers('GET', url, now()),
        'x-ebay-c-marketplace-id': 'EBAY_GB',
      },
    });
    // Nothing matches.
    if (res.status === 204) {
      await res.body?.cancel();
      return {};
    }
    // No Finances permission, or a signature eBay does not take: this call is refused, not the
    // account's access.
    if (res.status === 403) {
      await res.body?.cancel();
      throw new ProviderRejected('ebay', 'http_403');
    }
    // A 401 about OmniBridge's own signature says nothing about the seller's token. eBay's words
    // are only looked at, never kept. The worker also tells the two apart without them: a 401 with
    // a token eBay has just given is no sign-in failure (channel-finance.ts).
    if (res.status === 401) {
      const aboutSignature = /signature|signing/i.test(await res.text());
      throw aboutSignature
        ? new ProviderRejected('ebay', 'signature_refused')
        : new AuthFailed('ebay', false);
    }
    return ebayJson(res);
  }

  const offsetOf = (p: string | undefined) => Number(p ?? '0');
  const next = (offset: number, given: number, total: number) =>
    given > 0 && offset + given < total ? String(offset + given) : undefined;

  return {
    async financeTransactions(access, key, which, p) {
      const offset = offsetOf(p);
      const filter =
        'payoutRef' in which
          ? `payoutId:{${which.payoutRef}}`
          : `transactionDate:${range(which.from, which.to)}`;
      const r = parseEbayTransactions(
        await read(access, key, 'transaction', { filter, sort: 'transactionDate' }, offset),
      );
      return {
        items: r.transactions,
        next: next(offset, r.given, r.total),
        setAside: r.setAside,
        total: r.total,
      };
    },
    async financePayouts(access, key, which, p) {
      const offset = offsetOf(p);
      const filter = `payoutDate:${range(which.from, which.to)}`;
      const r = parseEbayPayouts(
        await read(access, key, 'payout', { filter, sort: 'payoutDate' }, offset),
      );
      return {
        items: r.payouts,
        next: next(offset, r.given, r.total),
        setAside: r.setAside,
        total: r.total,
      };
    },
  };
}
