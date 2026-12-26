import { generateKeyPairSync, verify } from 'node:crypto';
import { Secret } from '@omnibridge/crypto';
import { AuthFailed, ProviderRejected, type ProviderHttp } from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { ebayFinances } from './finances.ts';
import { EbaySigningKey, parseEbayPayouts, parseEbayTransactions } from './index.ts';

const gbp = (value: string) => ({ value, currency: 'GBP' });
const sale = {
  transactionId: 'T-1',
  transactionType: 'SALE',
  transactionDate: '2026-12-01T10:00:00.000Z',
  bookingEntry: 'CREDIT',
  amount: gbp('17.00'),
  orderId: 'E-1',
  payoutId: 'P-1',
  buyer: { username: 'PIIMARK-username' },
  transactionMemo: 'PIIMARK-memo',
  salesRecordReference: 'PIIMARK-record',
  totalFeeAmount: gbp('3.00'),
  orderLineItems: [
    {
      lineItemId: 'L-1',
      marketplaceFees: [
        { feeType: 'FINAL_VALUE_FEE', amount: gbp('2.50'), feeMemo: 'PIIMARK-fee-memo' },
        { feeType: 'FINAL_VALUE_FEE_FIXED_PER_ORDER', amount: gbp('0.30') },
      ],
    },
  ],
};
const sum = (rows: readonly { amount: number }[]) => rows.reduce((a, r) => a + r.amount, 0);
const read = (...given: unknown[]) => {
  const { transactions, setAside } = parseEbayTransactions({ transactions: given, total: 9 });
  return {
    entries: transactions.flatMap(({ parts, ...t }) => parts.map((p) => ({ ...t, ...p }))),
    setAside,
  };
};

describe('eBay finances (FEE-1, FEE-4, ADR-112)', () => {
  it('[FEE-1][FEE-4] a sale is its gross and its fees, which add up to what eBay books', () => {
    const { entries, setAside } = read(sale);
    expect(setAside).toEqual([]);
    expect(entries.map((e) => [e.line, e.amount])).toEqual([
      ['fee:FINAL_VALUE_FEE:L-1', -250],
      ['fee:FINAL_VALUE_FEE_FIXED_PER_ORDER:L-1', -30],
      // eBay's total says 20p more than the fees it names: listed, and nobody decided its VAT.
      ['fee:UNNAMED_FEE', -20],
      ['sale:SALE', 2000],
    ]);
    expect(sum(entries)).toBe(1700);
    expect(entries[0]).toMatchObject({
      transactionRef: 'SALE:T-1',
      orderRef: 'E-1',
      payoutRef: 'P-1',
      vat: null,
    });
  });

  it('[FEE-1][FEE-2] fees that eBay gives only as a total are still taken out of the sale and listed', () => {
    for (const orderLineItems of [undefined, null, [], [{ lineItemId: 'L-1' }]]) {
      const { entries } = read({ ...sale, orderLineItems });
      expect(entries.map((e) => [e.line, e.amount])).toEqual([
        ['fee:UNNAMED_FEE', -300],
        ['sale:SALE', 2000],
      ]);
    }
    // A charge is the fee itself: a total on it changes nothing.
    const charge = { ...sale, transactionType: 'NON_SALE_CHARGE', bookingEntry: 'DEBIT' };
    expect(read({ ...charge, orderLineItems: [] }).entries).toMatchObject([
      { kind: 'fee', amount: -1700 },
    ]);
  });

  it('[FIN-4][FEE-1] the buyer, the memos and the bank details never leave the parser', () => {
    const payout = {
      payoutId: 'P-1',
      payoutStatus: 'SUCCEEDED',
      payoutDate: '2026-12-02T10:00:00.000Z',
      amount: gbp('17.00'),
      payoutMemo: 'PIIMARK-payout-memo',
      bankReference: 'PIIMARK-bank',
      payoutInstrument: { nickname: 'PIIMARK-nickname', accountLastFourDigits: 'PIIMARK-1234' },
    };
    const out = JSON.stringify([read(sale), parseEbayPayouts({ payouts: [payout], total: 1 })]);
    expect(out).toContain('P-1');
    expect(out).not.toContain('PIIMARK');
  });

  it('[FEE-1] a refund gives the fees back; a charge and a credit are one row each', () => {
    const refund = {
      ...sale,
      transactionType: 'REFUND',
      bookingEntry: 'DEBIT',
      amount: gbp('17.50'),
      totalFeeAmount: gbp('2.50'),
      orderLineItems: [
        {
          lineItemId: 'L-1',
          marketplaceFees: [{ feeType: 'FINAL_VALUE_FEE', amount: gbp('2.50') }],
        },
      ],
    };
    expect(read(refund).entries.map((e) => [e.kind, e.amount])).toEqual([
      ['fee', 250],
      ['refund', -2000],
    ]);
    const charge = {
      transactionId: 'T-2',
      transactionType: 'NON_SALE_CHARGE',
      feeType: 'STORE_SUBSCRIPTION_FEE',
      transactionDate: sale.transactionDate,
      bookingEntry: 'DEBIT',
      amount: gbp('25.00'),
    };
    expect(read(charge).entries).toMatchObject([
      { kind: 'fee', code: 'STORE_SUBSCRIPTION_FEE', amount: -2500, orderRef: null },
    ]);
    const label = { ...charge, transactionType: 'SHIPPING_LABEL', feeType: null };
    expect(read({ ...label, taxes: [{ amount: gbp('4.17') }] }).entries).toMatchObject([
      { kind: 'fee', code: 'SHIPPING_LABEL', amount: -2500, vat: -417 },
    ]);
    const credit = { ...label, transactionType: 'CREDIT', bookingEntry: 'CREDIT' };
    expect(read(credit).entries).toMatchObject([{ kind: 'other', amount: 2500 }]);
  });

  it('[FEE-1] a transaction that is nothing any more is still said, without rows', () => {
    const { transactionId, transactionDate } = sale;
    const zero = {
      transactionId,
      transactionDate,
      transactionType: 'NON_SALE_CHARGE',
      bookingEntry: 'DEBIT',
      amount: gbp('0.00'),
    };
    const { transactions } = parseEbayTransactions({ transactions: [zero], total: 1 });
    expect(transactions).toMatchObject([{ transactionRef: 'NON_SALE_CHARGE:T-1', parts: [] }]);
  });

  it('[FEE-1][INT-5] a row in another currency or shape is counted, and the rest is kept', () => {
    const euro = { ...sale, amount: { value: '1.00', currency: 'EUR' } };
    const { entries, setAside } = read(euro, { transactionId: 'T-3' }, sale);
    expect(entries).toHaveLength(4);
    expect(setAside.map((s) => s.reason)).toEqual(['not_gbp', 'unreadable']);
  });

  it('[FIN-4][SEC-5][INT-5] an ID with white space or an @ is set aside and counted, never kept', () => {
    const lines = [{ lineItemId: 'Jane Example', marketplaceFees: [] }];
    const { entries, setAside } = read(
      { ...sale, transactionId: 'Jane Example 1 High St' },
      { ...sale, orderId: 'jane@example.test' },
      { ...sale, payoutId: 'P 1' },
      { ...sale, orderLineItems: lines },
    );
    expect(entries).toEqual([]);
    expect(setAside.map((s) => s.reason)).toEqual(Array(4).fill('unreadable'));
    const payout = { payoutId: 'P\t1', payoutStatus: 'SUCCEEDED', amount: gbp('1.00') };
    expect(parseEbayPayouts({ payouts: [payout], total: 1 })).toMatchObject({
      payouts: [],
      setAside: [{ reason: 'unreadable' }],
    });
  });

  it('[FEE-4] a payout has its state, and a day only once it is paid', () => {
    const state = (payoutStatus: string) =>
      parseEbayPayouts({
        payouts: [
          {
            payoutId: 'P',
            payoutStatus,
            payoutDate: '2026-12-02T10:00:00.000Z',
            amount: gbp('1.00'),
          },
        ],
      }).payouts[0];
    expect(state('SUCCEEDED')).toMatchObject({ state: 'paid', net: 100 });
    expect(state('SUCCEEDED')?.paidAt).toEqual(new Date('2026-12-02T10:00:00.000Z'));
    expect(state('TERMINAL_FAILED')).toMatchObject({ state: 'failed', paidAt: null });
    expect(state('INITIATED')).toMatchObject({ state: 'on_its_way', paidAt: null });
    expect(state('SOMETHING_NEW')).toMatchObject({ state: 'on_its_way' });
  });
});

describe('eBay signature (EBAY-6, ADR-108 5)', () => {
  const pair = generateKeyPairSync('ed25519');
  const der = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const stored = (private_key: string) =>
    new Secret(
      JSON.stringify({ id: 'k', private_key, jwe: 'jwe-1', expires_at: '2029-12-01T00:00:00Z' }),
    );

  it('[EBAY-6] signs the key header, method, path and host, as RFC 9421 says', () => {
    const url = new URL('https://apiz.ebay.com/sell/finances/v1/payout?limit=200');
    const at = new Date('2026-12-24T03:00:00.500Z');
    const h = EbaySigningKey.open(stored(der)).headers('GET', url, at);
    const params =
      '("x-ebay-signature-key" "@method" "@path" "@authority");created=' +
      String(Date.UTC(2026, 11, 24, 3) / 1000);
    expect(h['signature-input']).toBe(`sig1=${params}`);
    expect(h['x-ebay-signature-key']).toBe('jwe-1');
    const base = [
      '"x-ebay-signature-key": jwe-1',
      '"@method": GET',
      '"@path": /sell/finances/v1/payout',
      '"@authority": apiz.ebay.com',
      `"@signature-params": ${params}`,
    ].join('\n');
    const signature = /^sig1=:(.+):$/.exec(h['signature'] ?? '')?.[1] ?? '';
    expect(
      verify(undefined, Buffer.from(base), pair.publicKey, Buffer.from(signature, 'base64')),
    ).toBe(true);
  });

  it('[EBAY-6][INT-4] a refused signature is not taken for a dead seller token', async () => {
    const answer = async (status: number, message: string) => {
      const http = {
        base: () => new URL('https://apiz.ebay.com/'),
        request: () =>
          Promise.resolve(new Response(JSON.stringify({ errors: [{ message }] }), { status })),
      } as unknown as ProviderHttp;
      const token = { token: new Secret('synthetic'), expiresAt: new Date() };
      return ebayFinances(http)
        .financePayouts(token, EbaySigningKey.open(stored(der)), {
          from: new Date(0),
          to: new Date(),
        })
        .catch((err: unknown) => err);
    };
    const refused = await answer(401, 'Signature validation failed PIIMARK');
    expect(refused).toBeInstanceOf(ProviderRejected);
    expect(String(refused)).not.toContain('PIIMARK');
    expect(await answer(403, 'Insufficient permissions')).toBeInstanceOf(ProviderRejected);
    expect(await answer(401, 'Invalid access token')).toBeInstanceOf(AuthFailed);
  });

  it('[EBAY-6][SEC-6] a key that cannot be read is refused without quoting it', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    for (const bad of [stored('SECRETMARK'), stored(rsa), new Secret('SECRETMARK')]) {
      let message = '';
      try {
        EbaySigningKey.open(bad);
      } catch (err) {
        message = String(err);
      }
      expect(message).toBe('Error: The eBay signing key cannot be read');
    }
    expect(JSON.stringify(EbaySigningKey.open(stored(der)))).not.toContain(der);
  });
});
