import { londonDate } from '@omnibridge/core';
import { Secret } from '@omnibridge/crypto';
import { createLogger } from '@omnibridge/logger';
import { createAdsAdapter } from '@omnibridge/provider-ads';
import { withAmazonBackoff } from '@omnibridge/governor-amazon';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import { createDpdAdapter } from '@omnibridge/provider-dpd';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import { createEvriAdapter } from '@omnibridge/provider-evri';
import {
  AuthFailed,
  ProviderHttp,
  ProviderParserError,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
  type AccessToken,
} from '@omnibridge/provider-kit';
import { websiteChannelOrder } from '@omnibridge/order-ingest';
import { createWebsiteAdapter } from '@omnibridge/provider-website';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADS_CAMPAIGNS, ADS_UK_PROFILE } from './ads-data.ts';
import { ScenarioStore, type MockProvider, type Scenario } from './scenarios.ts';
import { buildMockServer } from './server.ts';

/**
 * Every adapter against the provider mocks (INT-1, INT-5): the mock answers go through the
 * adapters' own versioned parsers, buyer-like fields never come out, and every scenario switch
 * arrives at the adapter as its typed error.
 */
/** An order page with each order's buyer block (the only place PII may be) cleared. */
const withoutBuyer = (page: { items: readonly { buyer: unknown }[] }) => ({
  ...page,
  items: page.items.map((o) => ({ ...o, buyer: null })),
});

describe('adapters against provider-mocks (INT-1)', () => {
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  let http: ProviderHttp;
  const id = new Secret('synthetic-client-id');
  const secret = new Secret('synthetic-client-secret');
  const since = new Date('2026-11-20T10:30:00.000Z');
  let n = 0;
  /** A fresh account key per test, so scenarios never leak between them. */
  const account = () => new Secret(`TOKENMARK-account-${String((n += 1))}`);
  const on = (provider: MockProvider, credential: Secret, scenario: Scenario, count?: number) => {
    scenarios.set(provider, credential.reveal(), scenario, count);
  };

  beforeAll(async () => {
    const url = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: url });
  });
  afterAll(async () => {
    await mock.close();
  });

  const ebay = () => createEbayAdapter({ http, clientId: id, clientSecret: secret, pageSize: 2 });
  const amazon = () =>
    createAmazonAdapter({
      http,
      clientId: id,
      clientSecret: secret,
      sellerId: 'A1MOCKSELLER01',
      pageSize: 2,
    });

  it('[INT-1] eBay: token, the updated-since order read across pages, and the stock write', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    const first = await adapter.ordersUpdatedSince(token, since);
    expect(first.items.map((o) => o.externalId)).toEqual(['MOCK-1002', 'MOCK-1003']);
    expect(first.next).toBeUndefined();
    const all = await adapter.ordersUpdatedSince(token, new Date('2026-11-20T00:00:00.000Z'));
    expect(all.items).toHaveLength(2);
    expect(all.next).toBe('2');
    const rest = await adapter.ordersUpdatedSince(
      token,
      new Date('2026-11-20T00:00:00.000Z'),
      all.next,
    );
    expect(rest.items.map((o) => o.externalId)).toEqual(['MOCK-1003']);
    // M10: buyer fields leave the parser only in each order's `buyer` block (for pii-vault).
    const pages = [first, all, rest];
    expect(JSON.stringify(pages.map(withoutBuyer))).not.toContain('PIIMARK');
    expect(pages.flatMap((p) => p.items).every((o) => o.buyer?.name?.startsWith('PIIMARK'))).toBe(
      true,
    );
    expect(await adapter.pushStock(token, [{ sku: 'MOCK-SKU-1', quantity: 4 }])).toEqual({
      accepted: ['MOCK-SKU-1'],
      refused: [],
    });
  });

  it('[CS-1] eBay conversations page by page, without a title; messages, a reply, read and archived', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    const since = new Date(Date.now() - 30 * 86_400_000);
    const first = await adapter.conversations(token, since, 0);
    expect(first.items.map((c) => [c.conversationId, c.itemId, c.unread, c.archived])).toEqual([
      ['MOCK-CV-1', 'MOCK-L-1', 1, false],
      ['MOCK-CV-2', '110000000201', 0, false],
    ]);
    expect(JSON.stringify(first.items)).not.toContain('Conversation with');
    expect(first.next).toBe(2);
    const second = await adapter.conversations(token, since, 2);
    // The fourth has no message in these 30 days.
    expect(second.items.map((c) => [c.conversationId, c.archived])).toEqual([['MOCK-CV-3', true]]);
    expect(second).toMatchObject({ unreadable: 0, next: undefined });

    const thread = await adapter.messages(token, 'MOCK-CV-2', 0);
    expect(thread).toMatchObject({ total: 2, unreadable: 0 });
    expect(thread.items.map((m) => [m.sender, m.recipient, m.attachments])).toEqual([
      ['mock-seller', 'PIIMARK-buyer-2002', 0],
      ['PIIMARK-buyer-2002', 'mock-seller', 1],
    ]);
    expect(await adapter.ownUsername(token)).toBe('mock-seller');

    const sent = await adapter.sendMessage(token, 'MOCK-CV-2', 'It ships today.');
    expect(sent.sentAt).toBeInstanceOf(Date);
    const after = await adapter.messages(token, 'MOCK-CV-2', 0);
    expect(after.items[0]).toMatchObject({ messageId: sent.messageId, text: 'It ships today.' });

    await adapter.updateConversation(token, 'MOCK-CV-1', { read: true });
    await adapter.updateConversation(token, 'MOCK-CV-1', { archived: true });
    const [changed] = (await adapter.conversations(token, since, 0)).items.filter(
      (c) => c.conversationId === 'MOCK-CV-1',
    );
    expect(changed ?? (await adapter.conversations(token, since, 2)).items).toMatchObject({
      unread: 0,
      archived: true,
    });
  });

  it('[CS-1][DP-8] a refused or lost eBay message arrives as a typed error without its text', async () => {
    const adapter = ebay();
    const credential = account();
    const token = await adapter.authenticate(credential);
    const send = () =>
      adapter.sendMessage(token, 'MOCK-CV-1', 'PIIMARK-reply').catch((e: unknown) => e as Error);
    on('ebay', credential, 'message_refused', 1);
    const refused = await send();
    expect(refused).toBeInstanceOf(ProviderRejected);
    on('ebay', credential, 'lost_answer', 1);
    const lost = await send();
    expect(lost).toBeInstanceOf(ProviderUnavailable);
    expect([refused, lost].map((e) => (e instanceof Error ? e.message : ''))).not.toEqual(
      expect.arrayContaining([expect.stringContaining('PIIMARK')]),
    );
    on('ebay', credential, 'ebay_cap_exhausted', 1);
    await expect(send()).resolves.toMatchObject({ daily: true });
  });

  it('[CS-3][DP-8] eBay feedback is read by page, counted, and answered once', async () => {
    const adapter = ebay();
    const credential = account();
    const token = await adapter.authenticate(credential);
    const first = await adapter.feedback(token, 1);
    expect(first).toMatchObject({ pages: 3, unreadable: 0 });
    expect(first.items.map((f) => [f.rating, f.comment, f.itemTitle, f.transactionId])).toEqual([
      ['positive', 'Arrived next day', 'Mock mug', '10000001'],
      ['negative', 'Broken. Ring me on [removed]', 'Mock mug', '10000002'],
    ]);
    const second = await adapter.feedback(token, 2);
    // An auction's 0 is no order line, and an empty comment is none.
    expect(second.items.map((f) => [f.rating, f.comment, f.itemTitle, f.transactionId])).toEqual([
      ['neutral', 'It was late', 'Mock mug', null],
      ['positive', null, null, '10000001'],
    ]);
    expect(await adapter.feedbackCounts(token)).toEqual({
      '30': { positive: 1, neutral: 0, negative: 1 },
      '180': { positive: 1, neutral: 1, negative: 1 },
      '365': { positive: 2, neutral: 1, negative: 1 },
    });

    const bad = first.items[1];
    if (bad === undefined) throw new Error('no feedback');
    const words = 'Sorry & thank you <3 "Sam"';
    on('ebay', credential, 'lost_answer', 1);
    const reply = { feedbackId: bad.feedbackId, buyer: bad.buyer, text: words };
    await expect(adapter.respondToFeedback(token, reply)).rejects.toThrow(ProviderUnavailable);
    expect((await adapter.feedbackById(token, bad.feedbackId))?.reply).toBe(words);
    expect(await adapter.feedbackById(token, '1')).toBeUndefined();
    const again = await adapter.respondToFeedback(token, reply).catch((e: unknown) => e as Error);
    expect(again).toBeInstanceOf(ProviderRejected);
    expect((again as Error).message).not.toContain('PIIMARK');
  });

  it('[HLT-2][HLT-4] eBay seller standards: its own level and three rates per cycle, or none', async () => {
    const adapter = ebay();
    const credential = account();
    const token = await adapter.authenticate(credential);
    const current = await adapter.sellerStandards(token, 'CURRENT');
    expect(current).toMatchObject({
      level: 'top_rated',
      metrics: {
        transaction_defect_rate: {
          value: 0.31,
          count: 4,
          of: 1290,
          level: 'top_rated',
          from: '2025-12-01',
          to: '2026-11-30',
        },
        cases_without_resolution: { value: 0, count: 0 },
        late_delivery_rate: { value: 2.4 },
      },
    });
    const projected = await adapter.sellerStandards(token, 'PROJECTED');
    expect(projected?.level).toBe('above_standard');
    expect(projected?.month).toMatch(/^\d{4}-\d{2}$/);

    on('ebay', credential, 'no_seller_profile', 1);
    expect(await adapter.sellerStandards(token, 'CURRENT')).toBeNull();
    const other = account();
    on('ebay', other, 'report_changed_format', 1);
    const changed = await adapter.authenticate(other);
    await expect(adapter.sellerStandards(changed, 'CURRENT')).rejects.toThrow(ProviderParserError);
  });

  it('[EBAY-1][EBAY-4][INT-5] eBay getUser: the seller’s fixed ID, the same for each sign-in of one shop, and an answer without one is not taken', async () => {
    const adapter = ebay();
    const shop = `TOKENMARK-shop-${String((n += 1))}`;
    const idOf = async (credential: string) =>
      adapter.sellerId(await adapter.authenticate(new Secret(credential)));
    const first = await idOf(`${shop}#1`);
    expect(first).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(await idOf(`${shop}#2`)).toBe(first);
    expect(await idOf(`${shop}-other#1`)).not.toBe(first);

    const changed = account();
    on('ebay', changed, 'report_changed_format', 1);
    await expect(adapter.sellerId(await adapter.authenticate(changed))).rejects.toThrow(
      ProviderParserError,
    );
    const gone = account();
    const token = await adapter.authenticate(gone);
    on('ebay', gone, 'revoked');
    await expect(adapter.sellerId(token)).rejects.toThrow(AuthFailed);
  });

  it('[EBAY-7] eBay inventory items page by page number, as eBay’s spec says (offset is the page)', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    const first = await adapter.listListings(token);
    expect(first.items.map((l) => l.externalSku)).toEqual(['MOCK-SKU-1', 'MOCK-SKU-2']);
    const second = await adapter.listListings(token, first.next);
    expect(second.items.map((l) => l.externalSku)).toEqual(['MOCK-UNMATCHED-1']);
  });

  it('[EBAY-7] eBay discovery reads the Inventory API, then every active listing through Trading, variations included', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    const pages: {
      next: string | undefined;
      items: {
        externalSku: string;
        externalId: string;
        inventoryApi: boolean | null;
        listedByTrading?: true;
        quantity: number | null;
      }[];
    }[] = [];
    let page: string | undefined;
    do {
      const got = await adapter.listListings(token, page);
      pages.push({ next: got.next, items: [...got.items] });
      page = got.next;
    } while (page !== undefined && pages.length < 10);
    // Two Inventory API pages, then Trading's GetMyeBaySelling pages (each counted as Trading).
    expect(pages.map((p) => p.next)).toEqual(['1', 'trd:1', 'trd:2', 'trd:3', undefined]);
    expect(adapter.listingsApi('1')).toBe('sell.inventory');
    expect(adapter.listingsApi('trd:2')).toBe('trading');
    const trading = pages.slice(2).flatMap((p) => p.items);
    expect(trading.every((i) => i.listedByTrading === true && i.inventoryApi === null)).toBe(true);
    expect(trading.map((i) => [i.externalSku, i.externalId, i.quantity])).toEqual([
      ['MOCK-SKU-1', 'MOCK-L-1', 5],
      ['MOCK-SKU-2', 'MOCK-L-2', 8],
      ['MOCK-UNMATCHED-1', 'MOCK-L-3', 1],
      ['MOCK-LEGACY-1', '110000000201', 3],
      ['MOCK-VAR-S', '110000000202', 2],
      ['MOCK-VAR-M', '110000000202', 4],
    ]);
  });

  it('[EBAY-7][EBAY-6] a legacy listing’s stock goes through Trading’s ReviseInventoryStatus, at most 4 a call', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    const result = await adapter.pushTradingStock(token, [
      { sku: 'MOCK-LEGACY-1', itemId: '110000000201', quantity: 2 },
      { sku: 'MOCK-VAR-S', itemId: '110000000202', quantity: 1, variation: true },
      { sku: 'MOCK-GONE-1', itemId: '110000000999', quantity: 1 },
    ]);
    expect(result.accepted).toEqual(['MOCK-LEGACY-1', 'MOCK-VAR-S']);
    expect(result.refused).toEqual([{ sku: 'MOCK-GONE-1', code: 'ebay.trading.21916750' }]);
    const five = Array.from({ length: 5 }, (_, i) => ({
      sku: `MOCK-LEGACY-${String(i)}`,
      itemId: '110000000201',
      quantity: 1,
    }));
    await expect(adapter.pushTradingStock(token, five)).rejects.toBeInstanceOf(RangeError);
  });

  it('[TRK-1] eBay: a tracking upload names Evri by eBay’s own carrier code; a bulk stock write holds at most 25', async () => {
    const adapter = ebay();
    const token = await adapter.authenticate(account());
    // eBay's carrier enumeration (Trading XSD ShippingCarrierCodeType) has Hermes and DPD.
    for (const carrier of ['evri', 'dpd'] as const) {
      await expect(
        adapter.createShippingFulfilment(token, {
          orderId: 'MOCK-1002',
          lineItems: [{ lineItemId: 'MOCK-LI-1', quantity: 1 }],
          trackingNumber: 'H00MOCK000000001',
          carrier,
          shippedAt: '2026-11-21T10:00:00.000Z',
        }),
      ).resolves.toMatchObject({ fulfilmentId: expect.stringMatching(/^MOCK-FUL-/) as unknown });
    }
    const levels = Array.from({ length: 26 }, (_, i) => ({
      sku: `MOCK-BULK-${String(i)}`,
      quantity: i,
    }));
    const result = await adapter.pushStock(token, levels.slice(0, 25));
    expect(result.accepted).toHaveLength(25);
    expect(result.refused).toEqual([]);
    // One write is one call, counted before it is sent (RL-2): never more than eBay takes in one.
    await expect(adapter.pushStock(token, levels)).rejects.toBeInstanceOf(RangeError);
  });

  it('[INT-1] eBay scenarios: invalid_grant and revoked are revocations; cap exhaustion is a daily limit', async () => {
    const adapter = ebay();
    const grant = account();
    on('ebay', grant, 'invalid_grant');
    await expect(adapter.authenticate(grant)).rejects.toMatchObject({
      name: 'AuthFailed',
      revoked: true,
    });

    const revoked = account();
    const token = await adapter.authenticate(revoked);
    on('ebay', revoked, 'revoked');
    await expect(adapter.ordersUpdatedSince(token, since)).rejects.toMatchObject({
      name: 'AuthFailed',
      revoked: false,
    });
    await expect(adapter.authenticate(revoked)).rejects.toMatchObject({ revoked: true });

    const capped = account();
    const capToken = await adapter.authenticate(capped);
    on('ebay', capped, 'ebay_cap_exhausted', 1);
    const err = await adapter.ordersUpdatedSince(capToken, since).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimited);
    expect((err as RateLimited).daily).toBe(true);
    // Count 1: the switch turns itself off.
    await expect(adapter.ordersUpdatedSince(capToken, since)).resolves.toBeDefined();
  });

  it('[INT-1][AMZ-9][INV-9] Amazon: LWA token, v2026 orders across pages, the listings patch; a 429 storm carries the rate limit', async () => {
    const adapter = amazon();
    const credential = account();
    const token = await adapter.authenticate(credential);
    const first = await adapter.ordersUpdatedSince(token, since);
    expect(first.items.map((o) => o.externalId)).toEqual(['MOCK-1002', 'MOCK-1003']);
    expect(first.next).toBe('2');
    const rest = await adapter.ordersUpdatedSince(token, since, first.next);
    expect(rest.items.map((o) => o.externalId)).toEqual(['MOCK-2001']);
    expect(rest.next).toBeUndefined();
    const orders = [...first.items, ...rest.items];
    expect(orders.map((o) => [o.fba, o.state, o.totalPence])).toEqual([
      [false, 'awaiting_dispatch', 1998],
      [false, 'awaiting_dispatch', 3999],
      [true, 'dispatched', 1200],
    ]);
    // The seller ships their own orders: the buyer leaves the parser in `buyer` only, for
    // pii-vault. Amazon ships the FBA one: nobody's details are kept (INV-9).
    expect(JSON.stringify([first, rest].map(withoutBuyer))).not.toContain('PIIMARK');
    expect(orders.map((o) => o.buyer?.name?.startsWith('PIIMARK') ?? null)).toEqual([
      true,
      true,
      null,
    ]);
    expect(await adapter.pushStock(token, [{ sku: 'MOCK-SKU-1', quantity: 2 }])).toEqual({
      accepted: ['MOCK-SKU-1'],
      refused: [],
    });
    on('amazon', credential, 'rate_limit_storm');
    const err = await adapter.ordersUpdatedSince(token, since).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimited);
    expect((err as RateLimited).limitPerSecond).toBe(0.0056);

    const revoked = account();
    on('amazon', revoked, 'invalid_grant');
    await expect(adapter.authenticate(revoked)).rejects.toMatchObject({ revoked: true });
  });

  it('[AMZ-6][AMZ-7] Amazon first call: the seller sells in the UK and the token is that seller’s own', async () => {
    const adapter = amazon();
    const credential = account();
    const token = await adapter.authenticate(credential);
    expect(await adapter.sellsInUk(token)).toBe(true);
    expect(await adapter.isSeller(token, 'A1MOCKSELLER01')).toBe(true);
    on('amazon', credential, 'no_uk_marketplace');
    expect(await adapter.sellsInUk(token)).toBe(false);
    on('amazon', credential, 'seller_mismatch');
    expect(await adapter.isSeller(token, 'A1MOCKSELLER01')).toBe(false);
  });

  it('[INV-8][AMZ-9] Amazon stock (ADR-104 4): one patch per SKU, or one JSON_LISTINGS_FEED with a result per SKU, each step through the governor', async () => {
    const adapter = amazon();
    const credential = account();
    const token = await adapter.authenticate(credential);
    expect(
      await adapter.patchQuantity(token, 'A1MOCKSELLER01', { sku: 'MOCK-SKU-1', quantity: 4 }),
    ).toEqual({ accepted: true });
    expect(
      await adapter.patchQuantity(token, 'A1MOCKSELLER01', { sku: 'MOCK-BAD-1', quantity: 4 }),
    ).toEqual({ refused: 'amazon.4000001' });

    const steps: string[] = [];
    const call = <R>(api: string, fn: () => Promise<R>) => {
      steps.push(api);
      return fn();
    };
    const levels = [
      ...Array.from({ length: 22 }, (_, i) => ({ sku: `MOCK-FEED-SKU-${String(i)}`, quantity: i })),
      { sku: 'MOCK-BAD-2', quantity: 1 },
    ];
    const feedId = await adapter.submitStockFeed(token, 'A1MOCKSELLER01', levels, call);
    expect(feedId).toMatch(/^MOCK-FEED-\d+$/);
    expect(steps).toEqual(['feeds.createFeedDocument', 'feeds.upload', 'feeds.createFeed']);
    steps.length = 0;
    // Amazon is still processing it the first time it is asked, then it is DONE.
    expect(await adapter.stockFeedResult(token, feedId, levels, call)).toEqual({
      processing: true,
    });
    expect(await adapter.stockFeedResult(token, feedId, levels, call)).toEqual({
      accepted: levels.slice(0, 22).map((l) => l.sku),
      refused: [{ sku: 'MOCK-BAD-2', code: 'amazon.4000001' }],
    });
    expect(steps).toEqual([
      'feeds.getFeed',
      'feeds.getFeed',
      'feeds.getFeedDocument',
      'feeds.download',
    ]);
    on('amazon', credential, 'feed_fatal');
    const fatal = await adapter.submitStockFeed(token, 'A1MOCKSELLER01', levels, call);
    expect(await adapter.stockFeedResult(token, fatal, levels, call)).toEqual({
      accepted: [],
      refused: levels.map((l) => ({ sku: l.sku, code: 'amazon.feed_fatal' })),
    });
  });

  it('[CAT-5][INV-9] Amazon listings come from the listings report: create, wait, then rows from its gzip file', async () => {
    const adapter = amazon();
    const credential = account();
    const token = await adapter.authenticate(credential);
    const created = await adapter.listListings(token);
    expect(created).toMatchObject({ items: [], waitMs: 60_000 });
    expect(created.next).toMatch(/^report:/);
    expect(adapter.listingsApi(undefined)).toBe('reports.createReport');
    expect(adapter.listingsApi(created.next)).toBe('reports.getReport');
    // Amazon is still building it: the same page again, a minute later.
    const waiting = await adapter.listListings(token, created.next);
    expect(waiting).toMatchObject({ items: [], next: created.next, waitMs: 60_000 });
    const ready = await adapter.listListings(token, created.next);
    expect(ready.next).toMatch(/^rows:0:/);
    expect(adapter.listingsApi(ready.next)).toBe('reports.getReportDocument');
    // The mock refuses the download if our access token is sent to the document host.
    const rows = await adapter.listListings(token, ready.next);
    expect(rows.next).toBeUndefined();
    expect(rows.items.map((l) => [l.externalSku, l.fulfilment, l.quantity])).toEqual([
      ['MOCK-SKU-1', 'mfn', 5],
      ['MOCK-SKU-2', 'mfn', 8],
      ['MOCK-UNMATCHED-1', 'mfn', 1],
      ['MOCK-SKU-1-FBA', 'fba', null],
    ]);
    await adapter.close();

    on('amazon', credential, 'report_fatal');
    const failed = await adapter.listListings(token);
    await expect(adapter.listListings(token, failed.next)).rejects.toMatchObject({
      name: 'ProviderRejected',
      code: 'report_failed',
    });
  });

  it('[RL-1] a 429 storm from the mock backs off with full jitter and recovers, learning the rate', async () => {
    const adapter = amazon();
    const credential = account();
    const token = await adapter.authenticate(credential);
    on('amazon', credential, 'rate_limit_storm', 3);
    const waits: number[] = [];
    const learned: number[] = [];
    const orders = await withAmazonBackoff(() => adapter.ordersUpdatedSince(token, since), {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      onRateLimit: (rate) => {
        learned.push(rate);
      },
    });
    expect(orders.items.map((o) => o.externalId)).toEqual(['MOCK-1002', 'MOCK-1003']);
    // Half of 1 s, 2 s and 4 s: full jitter under the growing cap.
    expect(waits).toEqual([500, 1_000, 2_000]);
    expect(learned).toEqual([0.0056, 0.0056, 0.0056]);
  });

  it('[INT-1][EVRI-2][EVRI-3][EVRI-5] Evri: code exchange, parcels, labels by barcode, as its specification', async () => {
    const adapter = createEvriAdapter({ http, clientId: id, clientSecret: secret });
    // The mock's account key is the code the admin pasted.
    const code = `TOKENMARK-evri-${String((n += 1))}`;
    const grant = await adapter.exchangeCode(code);
    const token: AccessToken = await adapter.authenticate(grant.token);
    const recipient = {
      firstName: 'PIIMARK-Jo',
      lastName: 'PIIMARK-Bloggs',
      lines: ['PIIMARK-1 Street', 'Testville'],
      postcode: 'TE1 1ST',
    };
    const parcel = {
      clientUid: 'MOCK-1001-1',
      deliveryReference: 'MOCK-1001',
      itemDescription: 'Mug',
      weightGrams: 500,
      valuePence: 1299n,
      service: 'standard' as const,
      recipient,
    };
    const created = await adapter.createParcel(token, parcel);
    expect(created.state).toBe('created');
    const barcode = created.state === 'created' ? created.barcode : '';
    const pdf = Buffer.from(await adapter.fetchLabel(token, barcode, 'THERMAL')).toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    // The same clientUID again is a 400: never a second parcel.
    expect(await adapter.createParcel(token, parcel)).toEqual({ state: 'duplicate' });

    // AT-12: an INVALID parcel inside a 200, with its code and path; nothing personal comes out.
    scenarios.set('evri', code, 'invalid_parcel', 1);
    const invalid = await adapter.createParcel(token, { ...parcel, clientUid: 'MOCK-1001-2' });
    expect(invalid).toEqual({
      state: 'invalid',
      errors: [
        { code: 'evri.delivery_unavailable', fields: ['deliveryDetails.deliveryAddress.postcode'] },
      ],
    });
    expect(JSON.stringify(invalid)).not.toContain('PIIMARK');
    // A line over 32 characters is refused by Evri itself.
    const long = await adapter.createParcel(token, {
      ...parcel,
      clientUid: 'MOCK-1001-3',
      recipient: { ...recipient, lines: ['x'.repeat(33)] },
    });
    expect(long.state).toBe('invalid');

    // EVRI-5: a 403 is a label that cannot be printed; an unknown barcode is a 404.
    scenarios.set('evri', code, 'not_printable', 1);
    const notPrintable = await adapter
      .fetchLabel(token, barcode, 'THERMAL')
      .catch((e: unknown) => e);
    expect((notPrintable as ProviderRejected).code).toBe('evri.label_not_printable');
    const unknown = await adapter
      .fetchLabel(token, 'H00UNKNOWN', 'THERMAL')
      .catch((e: unknown) => e);
    expect((unknown as ProviderRejected).code).toBe('evri.barcode_unknown');

    // EVRI-2: a revoked account answers 401, a lost authorisation.
    scenarios.set('evri', code, 'revoked');
    expect(await adapter.createParcel(token, parcel).catch((e: unknown) => e)).toBeInstanceOf(
      AuthFailed,
    );
  });

  it('[INT-1] DPD: login, services, shipment and label; an invalid parcel is a typed rejection', async () => {
    const adapter = createDpdAdapter({ http });
    const credential = account();
    const token = await adapter.authenticate(credential);
    expect((await adapter.listServices(token, 'GB', 'GB', [])).map((s) => s.code)).toContain(
      '1^12',
    );
    const order = {
      reference: 'MOCK-1002',
      address: {
        name: 'PIIMARK-Name',
        line1: 'PIIMARK-2 Street',
        city: 'Testville',
        postcode: 'TE1 1ST',
        country: 'GB',
      },
    };
    const shipment = await adapter.createShipment(token, order, [{ weightGrams: 900 }], '1^12');
    expect(shipment.trackingNumbers).toEqual(['15500000000001']);
    expect(
      Buffer.from(await adapter.getLabel(token, shipment.carrierShipmentRef, 'pdf')).toString(),
    ).toContain('%PDF');
    expect(await adapter.tracking(token, '15500000000001')).toHaveLength(1);
    on('dpd', credential, 'invalid_parcel', 1);
    await expect(
      adapter.createShipment(token, order, [{ weightGrams: 900 }], '1^12'),
    ).rejects.toMatchObject({ name: 'ProviderRejected', code: 'dpd.1008' });
  });

  it('[INT-1] website and Amazon Ads: one read and one write each', async () => {
    // M11: the website's key, the signing secret and its base URL, as db-main assembles them.
    const site = createWebsiteAdapter({ http, toChannelOrder: websiteChannelOrder });
    const key = account();
    const token = await site.authenticate(
      new Secret(
        JSON.stringify({
          apiKey: key.reveal(),
          signingSecret: 'obs_mock-secret',
          baseUrl: 'https://shop.example.test',
        }),
      ),
    );
    const orders = await site.ordersUpdatedSince(token, since);
    expect(orders.items.map((o) => o.externalId)).toEqual(['MOCK-1002', 'MOCK-1003']);
    expect(JSON.stringify(withoutBuyer(orders))).not.toContain('PIIMARK');
    expect(orders.items.every((o) => o.buyer?.name?.startsWith('PIIMARK'))).toBe(true);
    expect(await site.pushStock(token, [{ sku: 'MOCK-SKU-2', quantity: 1 }], 'write-1')).toEqual({
      accepted: ['MOCK-SKU-2'],
      refused: [],
    });
    await site.pushShipment(
      token,
      'MOCK-1002',
      {
        carrier: 'evri',
        service: '48h',
        trackingNumbers: ['T123'],
        shippedAt: since.toISOString(),
      },
      'write-2',
    );
    on('website', key, 'revoked');
    await expect(site.ordersUpdatedSince(token, since)).rejects.toBeInstanceOf(AuthFailed);

    const ads = createAdsAdapter({ http, clientId: id, clientSecret: secret });
    const adsToken = await ads.authenticate(account());
    expect(await ads.profiles(adsToken)).toEqual([{ profileId: '1234567890', countryCode: 'UK' }]);
    expect(
      await ads.updateCampaigns(adsToken, '1234567890', 'sponsored_products', [
        { id: ADS_CAMPAIGNS.manual, state: 'paused' },
      ]),
    ).toEqual([{ result: 'done', id: ADS_CAMPAIGNS.manual }]);
  });

  describe('Amazon Ads edits', () => {
    const SP = 'sponsored_products';
    const ads = () => createAdsAdapter({ http, clientId: id, clientSecret: secret });
    const campaign = (name: string) =>
      ({
        name,
        targeting: 'manual',
        dailyBudgetPence: 1250,
        startDate: londonDate(new Date()),
        bidStrategy: 'down_only',
      }) as const;
    const doneId = (result: { result: string; id?: string } | undefined): string => {
      if (result?.id === undefined) throw new Error(`not done: ${String(result?.result)}`);
      return result.id;
    };

    it('[AD-2] a campaign is made step by step, found again, and changed', async () => {
      const adapter = ads();
      const token = await adapter.authenticate(account());
      const wanted = campaign('Mock hoses [ob-1]');
      const campaignId = doneId(await adapter.createCampaign(token, ADS_UK_PROFILE, wanted));
      expect(await adapter.createCampaign(token, ADS_UK_PROFILE, wanted)).toEqual({
        result: 'exists',
      });
      const campaignNow = async () =>
        (await adapter.findCampaigns(token, ADS_UK_PROFILE, SP, { name: wanted.name })).items;
      expect(await campaignNow()).toEqual([
        {
          id: campaignId,
          name: wanted.name,
          adProduct: SP,
          targeting: 'manual',
          state: 'paused',
          budget: { period: 'daily', pence: 1250 },
          startDate: wanted.startDate,
          endDate: null,
          bidStrategy: 'down_only',
        },
      ]);

      const group = { campaignId, name: 'Hoses', defaultBidPence: 29 };
      const adGroupId = doneId(await adapter.createAdGroup(token, ADS_UK_PROFILE, group));
      const groupNow = async () =>
        (await adapter.findAdGroups(token, ADS_UK_PROFILE, { campaignId })).items;
      expect(await groupNow()).toEqual([
        { id: adGroupId, campaignId, name: 'Hoses', state: 'enabled', defaultBidPence: 29 },
      ]);

      const skus = ['MOCK-SKU-1', 'MOCK-BAD-1', 'MOCK-SKU-2', 'MOCK-SKU-1'];
      const made = await adapter.createProductAds(token, ADS_UK_PROFILE, adGroupId, skus);
      expect(made.map((r) => r.result)).toEqual(['done', 'refused', 'done', 'exists']);
      expect((await adapter.findProductAds(token, ADS_UK_PROFILE, adGroupId)).items).toEqual([
        { id: doneId(made[0]), adGroupId, sku: 'MOCK-SKU-1', state: 'enabled' },
        { id: doneId(made[2]), adGroupId, sku: 'MOCK-SKU-2', state: 'enabled' },
      ]);

      const keyword = { negative: false, adGroupId, matchType: 'exact' } as const;
      const negative = { negative: true, matchType: 'phrase' } as const;
      const words = await adapter.createKeywords(token, ADS_UK_PROFILE, [
        { ...keyword, text: 'garden hose', bidPence: 40 },
        { ...keyword, text: 'long hose', bidPence: null },
        { ...keyword, text: 'cheap hose', bidPence: 1 },
        { ...negative, text: 'second hand', level: 'ad_group', parentId: adGroupId },
        { ...negative, text: 'free', level: 'campaign', parentId: campaignId },
        { ...negative, text: 'free', level: 'campaign', parentId: 'unknown' },
      ]);
      expect(words.map((r) => r.result)).toEqual([
        'done',
        'done',
        'out_of_range',
        'done',
        'done',
        'gone',
      ]);
      const targets = async (level: 'ad_group' | 'campaign', isNegative: boolean) => {
        const parentIds = [level === 'campaign' ? campaignId : adGroupId];
        const by = { level, parentIds, negative: isNegative };
        const { items } = await adapter.findTargets(token, ADS_UK_PROFILE, by);
        return items.map((t) => [t.id, t.text, t.matchType, t.bidPence, t.state]);
      };
      const first = doneId(words[0]);
      expect(await targets('ad_group', false)).toEqual([
        [first, 'garden hose', 'exact', 40, 'enabled'],
        [doneId(words[1]), 'long hose', 'exact', null, 'enabled'],
      ]);
      expect(await targets('ad_group', true)).toEqual([
        [doneId(words[3]), 'second hand', 'phrase', null, 'enabled'],
      ]);
      // The mock answers a campaign's filter with the ad group's negative too.
      expect(await targets('campaign', true)).toEqual([
        [doneId(words[4]), 'free', 'phrase', null, 'enabled'],
      ]);

      const changes = [{ id: campaignId, budget: { period: 'daily', pence: 2999 } } as const];
      expect(await adapter.updateCampaigns(token, ADS_UK_PROFILE, SP, changes)).toEqual([
        { result: 'done', id: campaignId },
      ]);
      expect(await campaignNow()).toMatchObject([
        { state: 'paused', budget: { period: 'daily', pence: 2999 } },
      ]);
      await adapter.updateAdGroupBids(token, ADS_UK_PROFILE, [
        { id: adGroupId, defaultBidPence: 57 },
      ]);
      expect(await groupNow()).toMatchObject([{ defaultBidPence: 57 }]);
      expect(
        await adapter.updateTargets(token, ADS_UK_PROFILE, [
          { id: first, bidPence: 45, state: 'paused' },
          { id: 'unknown', bidPence: 45 },
        ]),
      ).toEqual([{ result: 'done', id: first }, { result: 'gone' }]);
      expect((await targets('ad_group', false))[0]).toEqual([
        first,
        'garden hose',
        'exact',
        45,
        'paused',
      ]);
    });

    it('[AD-2] budgets of brand and display campaigns change, and archived ones do not', async () => {
      const adapter = ads();
      const token = await adapter.authenticate(account());
      const { brandLifetime, display, archived } = ADS_CAMPAIGNS;
      const cases = [
        ['sponsored_brands', brandLifetime, 'lifetime', 'done'],
        ['sponsored_display', display, 'daily', 'done'],
        [SP, archived, 'daily', 'gone'],
      ] as const;
      for (const [product, campaignId, period, result] of cases) {
        const budget = { period, pence: 60_050 };
        const [got] = await adapter.updateCampaigns(token, ADS_UK_PROFILE, product, [
          { id: campaignId, budget },
        ]);
        expect(got?.result).toBe(result);
        const found = await adapter.findCampaigns(token, ADS_UK_PROFILE, product, {
          ids: [campaignId],
        });
        expect(found.items).toHaveLength(1);
        if (result === 'done') expect(found.items[0]?.budget).toEqual(budget);
        else expect(found.items[0]?.state).toBe('archived');
      }
    });

    it('[AD-2] after a lost answer the campaign is found by its name', async () => {
      const adapter = ads();
      const credential = account();
      const token = await adapter.authenticate(credential);
      const wanted = campaign('Mock lost [ob-2]');
      on('amazon_ads', credential, 'lost_answer', 1);
      await expect(adapter.createCampaign(token, ADS_UK_PROFILE, wanted)).rejects.toBeInstanceOf(
        ProviderUnavailable,
      );
      const found = await adapter.findCampaigns(token, ADS_UK_PROFILE, SP, { name: wanted.name });
      expect(found.items.map((c) => [c.name, c.state])).toEqual([[wanted.name, 'paused']]);
    });

    it('[AD-2] an item left out is unknown, a refused one refused, and a viewer may not edit', async () => {
      const adapter = ads();
      const credential = account();
      const token = await adapter.authenticate(credential);
      const { auto, manual } = ADS_CAMPAIGNS;
      const pause = () =>
        adapter.updateCampaigns(token, ADS_UK_PROFILE, SP, [
          { id: auto, state: 'paused' },
          { id: manual, state: 'paused' },
        ]);
      const second = { result: 'done', id: manual };
      on('amazon_ads', credential, 'ads_edit_silent', 1);
      expect(await pause()).toEqual([{ result: 'unknown' }, second]);
      on('amazon_ads', credential, 'ads_edit_refused', 1);
      expect(await pause()).toEqual([{ result: 'refused' }, second]);
      on('amazon_ads', credential, 'rate_limit_storm', 1);
      await expect(pause()).rejects.toMatchObject({ name: 'RateLimited', retryAfterMs: 1000 });
      on('amazon_ads', credential, 'ads_view_only');
      await expect(pause()).rejects.toMatchObject({
        name: 'ProviderRejected',
        code: 'ads_no_access',
      });
    });
  });

  it('[INT-3] a scenario switch is set and cleared over HTTP, as dev and CI use it', async () => {
    const set = await mock.inject({
      method: 'POST',
      url: '/_mock/scenarios',
      payload: { provider: 'ebay', account: 'x', scenario: 'revoked' },
    });
    expect(set.statusCode).toBe(204);
    const bad = await mock.inject({
      method: 'POST',
      url: '/_mock/scenarios',
      payload: { provider: 'ebay', scenario: 'scrape_everything' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await mock.inject({ method: 'DELETE', url: '/_mock/scenarios' })).statusCode).toBe(204);
  });
});
