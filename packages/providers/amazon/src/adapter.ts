/**
 * Amazon SP-API as a ChannelAdapter (INT-1): an LWA access token from the refresh token, the first
 * call after connecting (AMZ-6), the Orders API v2026-01-01 "updated since" read, the listings
 * report (CAT-5) and the Listings Items stock patch. Each answer goes through a versioned parser.
 */
import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  defineParser,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
  readJson,
  retryAfterMs,
  type AccessToken,
  type ChannelAdapter,
  type ChannelOrder,
  type FinancePage,
  type FinancePayout,
  type FinanceTransaction,
  type ListingInfo,
  type OrderSource,
  type Page,
  type ProviderHttp,
  type StockLevel,
  type TokenGrant,
  type WriteResult,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { AMAZON_APIS, UK_MARKETPLACE_ID } from './apis.ts';
import { parseAmazonPayouts, parseAmazonTransactions } from './finances.ts';
import { openListingsReport, type ListingsReport } from './listings-report.ts';
import { readReportText } from './report-text.ts';
import { parseAmazonOrderPage } from './orders.ts';

/** What searchOrders adds to each order: only what is stored (DP-5), so no costs or promotions. */
const ORDER_DATA = 'BUYER,RECIPIENT,PROCEEDS,CANCELLATION,FULFILLMENT,PACKAGES';

const LwaV1 = defineParser(
  'amazon',
  'lwa_token',
  1,
  z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive(),
    refresh_token: z.string().min(1).optional(),
  }),
);

const ParticipationsV1 = defineParser(
  'amazon',
  'participations',
  1,
  z.object({
    payload: z.array(
      z.object({
        marketplace: z.object({ id: z.string() }),
        participation: z.object({ isParticipating: z.boolean() }),
      }),
    ),
  }),
);

const ReportCreatedV1 = defineParser(
  'amazon',
  'report_created',
  1,
  z.object({ reportId: z.string().min(1).max(200) }),
);

const ReportV1 = defineParser(
  'amazon',
  'report',
  1,
  z.object({
    processingStatus: z.enum(['CANCELLED', 'DONE', 'FATAL', 'IN_PROGRESS', 'IN_QUEUE']),
    reportDocumentId: z.string().min(1).max(500).optional(),
  }),
);

const ReportDocumentV1 = defineParser(
  'amazon',
  'report_document',
  1,
  z.object({ url: z.url(), compressionAlgorithm: z.literal('GZIP').optional() }),
);

const ListingsPatchV1 = defineParser(
  'amazon',
  'listings_patch',
  1,
  z.object({
    sku: z.string(),
    status: z.enum(['ACCEPTED', 'INVALID', 'VALID']),
    issues: z.array(z.object({ code: z.string() })).optional(),
  }),
);

const FeedDocumentCreatedV1 = defineParser(
  'amazon',
  'feed_document_created',
  1,
  z.object({ feedDocumentId: z.string().min(1).max(500), url: z.url() }),
);

const FeedCreatedV1 = defineParser(
  'amazon',
  'feed_created',
  1,
  z.object({ feedId: z.string().min(1).max(200) }),
);

const FeedV1 = defineParser(
  'amazon',
  'feed',
  1,
  z.object({
    processingStatus: z.enum(['CANCELLED', 'DONE', 'FATAL', 'IN_PROGRESS', 'IN_QUEUE']),
    resultFeedDocumentId: z.string().min(1).max(500).optional(),
  }),
);

const FeedDocumentV1 = defineParser(
  'amazon',
  'feed_document',
  1,
  z.object({ url: z.url(), compressionAlgorithm: z.literal('GZIP').optional() }),
);

/**
 * The JSON_LISTINGS_FEED processing report (version 2.0): an issue names the message it is about.
 * [Verify in testing]: the models do not hold this schema; it is built from Amazon's documentation.
 */
const FeedResultV1 = defineParser(
  'amazon',
  'listings_feed_result',
  1,
  z.object({
    issues: z
      .array(
        z.object({
          messageId: z.number().int().min(1),
          code: z.string().max(200),
          severity: z.string().max(20),
        }),
      )
      .optional(),
  }),
);

/** getSolicitationActionsForOrder: the names of what Amazon allows for the order now. */
const ReviewActionsV1 = defineParser(
  'amazon',
  'solicitation_actions',
  1,
  z.object({ _links: z.object({ actions: z.array(z.object({ name: z.string() })) }) }),
);
/** [Verify in testing]: the action's name is the last part of its path in Amazon's model. */
const REVIEW_ACTION = 'productReviewAndSellerFeedback';

/** getOrder with PACKAGES only: what was confirmed shipped, and nothing about the buyer. */
const OrderPackagesV1 = defineParser(
  'amazon',
  'order_packages',
  1,
  z.object({
    order: z.object({
      packages: z.array(z.object({ trackingNumber: z.string().max(200).optional() })).optional(),
    }),
  }),
);

/**
 * Amazon's carrier codes for the two carriers OmniBridge ships with (TRK-1).
 * [Verify in testing]: Amazon UK's list names them so.
 */
const CARRIER_CODES = { evri: 'Evri', dpd: 'DPD' } as const;

/** One shipment confirmation (TRK-1): IDs and numbers only (invariant 7a). */
export interface AmazonShipment {
  orderId: string;
  packageReferenceId: string;
  items: readonly { orderItemId: string; quantity: number }[];
  trackingNumber: string;
  carrier: keyof typeof CARRIER_CODES;
  shippedAt: string;
}

/** A stable code from one of Amazon's issue codes (never its message). */
const issueCode = (code: string) =>
  `amazon.${
    code
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .slice(0, 40) || 'issue'
  }`;

/** One call of several, admitted by the governor and counted under its own API (RL-1, RL-5). */
export type GovernedCall = <R>(api: string, fn: () => Promise<R>) => Promise<R>;

export interface AmazonAdapterOptions {
  http: ProviderHttp;
  clientId: Secret;
  clientSecret: Secret;
  /** The seller whose listings are written; not needed to read. */
  sellerId?: string;
  /** Orders per page, 100 at most (a smaller page is for tests). */
  pageSize?: number;
  now?: () => Date;
}

/** Rows of the listings report stored in one transaction. */
const REPORT_ROWS = 500;
/** How long to wait before asking again whether a report is ready. */
const REPORT_WAIT_MS = 60_000;
/** A report document is one download, read while its rows are stored. */
const DOCUMENT_TIMEOUT_MS = 20 * 60_000;

export type AmazonAdapter = Omit<ChannelAdapter, 'ordersUpdatedSince'> &
  OrderSource & {
    exchangeCode(code: string): Promise<TokenGrant>;
    /** AMZ-6 (6): whether the seller sells on the UK marketplace. */
    sellsInUk(access: AccessToken): Promise<boolean>;
    /**
     * AMZ-7: whether this access is that seller's own. The consent return only claims an ID, and
     * Amazon answers for a seller's listings with that seller's token alone.
     */
    isSeller(access: AccessToken, sellerId: string): Promise<boolean>;
    /** CAT-5: the operation a discovery page is counted under. */
    listingsApi(page: string | undefined): string;
    /** T-1802: asks for a report on the UK marketplace; its ID. */
    requestReport(access: AccessToken, type: AmazonReportType, from?: Date): Promise<string>;
    reportState(access: AccessToken, reportId: string): Promise<AmazonReportState>;
    /** A ready report, whole: only for the small ones (AMAZON_REPORTS). */
    readReport(access: AccessToken, documentId: string): Promise<string>;
    /** Stops a report download a scan did not read to its end. */
    close(): Promise<void>;
    /** ADR-104 4: one merchant-fulfilled listing's quantity, through patchListingsItem. */
    patchQuantity(
      access: AccessToken,
      sellerId: string,
      level: StockLevel,
    ): Promise<{ accepted: true } | { refused: string }>;
    /** ADR-104 4: many levels as one JSON_LISTINGS_FEED, each step through `call`; its feed ID. */
    submitStockFeed(
      access: AccessToken,
      sellerId: string,
      levels: readonly StockLevel[],
      call: GovernedCall,
    ): Promise<string>;
    /** TRK-1: Orders v0 confirmShipment (no v2026 successor yet): one package, its tracking. */
    confirmShipment(access: AccessToken, shipment: AmazonShipment): Promise<void>;
    /** ADR-090 (2): whether the order already holds a package with this tracking number. */
    shipmentConfirmed(
      access: AccessToken,
      orderId: string,
      trackingNumber: string,
    ): Promise<boolean>;
    /** CS-5: whether Amazon allows a review request for this order now. */
    mayAskForReview(access: AccessToken, orderId: string): Promise<boolean>;
    /** CS-5: asks Amazon to send the buyer its one review request. */
    askForReview(access: AccessToken, orderId: string): Promise<void>;
    /**
     * FEE-1: transactions by the time Amazon posted them (at most 180 days), or all of one payout.
     * A page can be empty and still have a next one.
     */
    financeTransactions(
      access: AccessToken,
      which: { from: Date; to: Date } | { payoutRef: string },
      page?: string,
    ): Promise<FinancePage<FinanceTransaction>>;
    /** FEE-4: payouts whose period starts in this time. */
    financePayouts(
      access: AccessToken,
      which: { from: Date; to: Date },
      page?: string,
    ): Promise<FinancePage<FinancePayout>>;
    /** The feed's outcome: still processing, or a result per SKU (INV-8). */
    stockFeedResult(
      access: AccessToken,
      feedId: string,
      levels: readonly StockLevel[],
      call: GovernedCall,
    ): Promise<{ processing: true } | WriteResult>;
  };

/** The daily reports read whole (T-1802). */
export const AMAZON_REPORTS = {
  health: 'GET_V2_SELLER_PERFORMANCE_REPORT',
  feedback: 'GET_SELLER_FEEDBACK_DATA',
  returns: 'GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE',
} as const;
export type AmazonReportType =
  (typeof AMAZON_REPORTS)[keyof typeof AMAZON_REPORTS] | 'GET_MERCHANT_LISTINGS_ALL_DATA';

/** `none`: Amazon cancelled it, which it does when there is no data. */
export type AmazonReportState =
  | { state: 'waiting' }
  | { state: 'none' }
  | { state: 'failed' }
  | { state: 'ready'; documentId: string };

/** The merchant-fulfilled quantity of one listing (fulfillment_availability, DEFAULT channel). */
const quantityPatch = (level: StockLevel) => ({
  op: 'replace',
  path: '/attributes/fulfillment_availability',
  value: [{ fulfillment_channel_code: 'DEFAULT', quantity: level.quantity }],
});

/** A JSON_LISTINGS_FEED (version 2.0) of quantity patches: message n is the n-th level. */
function listingsFeed(sellerId: string, levels: readonly StockLevel[]) {
  return {
    header: { sellerId, version: '2.0', issueLocale: 'en_GB' },
    messages: levels.map((level, i) => ({
      messageId: i + 1,
      sku: level.sku,
      operationType: 'PATCH',
      productType: 'PRODUCT',
      patches: [quantityPatch(level)],
    })),
  };
}

/** SP-API 429: `x-amzn-RateLimit-Limit` (requests per second) when Amazon sends it (AMZ-9). */
async function spJson(res: Response): Promise<unknown> {
  if (res.status === 429) {
    const limit = Number(res.headers.get('x-amzn-ratelimit-limit'));
    const after = retryAfterMs(res);
    await res.body?.cancel();
    throw new RateLimited('amazon', {
      ...(Number.isFinite(limit) && limit > 0 ? { limitPerSecond: limit } : {}),
      ...(after === undefined ? {} : { retryAfterMs: after }),
    });
  }
  return readJson('amazon', res);
}

export function createAmazonAdapter(options: AmazonAdapterOptions): AmazonAdapter {
  const now = options.now ?? (() => new Date());
  const lwa = options.http.base('amazon', 'lwa');
  const api = options.http.base('amazon', 'api');
  const expiry = (s: number) => new Date(now().getTime() + s * 1000);

  async function token(params: Record<string, string>) {
    const res = await options.http.request('amazon', {
      url: new URL('auth/o2/token', lwa),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...params,
        client_id: options.clientId.reveal(),
        client_secret: options.clientSecret.reveal(),
      }).toString(),
    });
    if (res.status === 400) {
      const err = (await res.json().catch(() => ({}))) as { error?: unknown };
      // AMZ-12: invalid_grant marks the account Needs re-authorisation at once.
      if (err.error === 'invalid_grant') throw new AuthFailed('amazon', true);
      throw new ProviderRejected('amazon', 'http_400');
    }
    return LwaV1.parse(await readJson('amazon', res));
  }

  const headers = (t: AccessToken) => ({ 'x-amz-access-token': t.token.reveal() });
  const get = async (access: AccessToken, url: URL) =>
    spJson(await options.http.request('amazon', { url, headers: headers(access) }));

  // The report document this adapter is reading: which one, and the row it is at. An adapter is
  // made for one job, so this never outlives the run.
  let open: { page: string; report: ListingsReport } | undefined;
  const close = async () => {
    const was = open;
    open = undefined;
    await was?.report.close();
  };

  /**
   * A Finances call. As for Solicitations below, a 403 refuses this call (no Finance role), not the
   * account's access.
   */
  const finances = async (access: AccessToken, path: string, params: Record<string, string>) => {
    const url = new URL(`finances/${path}`, api);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const res = await options.http.request('amazon', { url, headers: headers(access) });
    if (res.status === 403) {
      await res.body?.cancel();
      throw new ProviderRejected('amazon', 'http_403');
    }
    return spJson(res);
  };

  /**
   * A Solicitations call. A 403 here is a refusal of this call (no Buyer Solicitation role, or an
   * order that is not the seller's), not of the account's access: read as an auth failure it would
   * mark the account Needs re-authorisation and start its deletion clock (AMZ-12, AMZ-13).
   */
  const solicitation = async (access: AccessToken, method: 'GET' | 'POST', path: string) => {
    const url = new URL(`solicitations/v1/orders/${path}`, api);
    url.searchParams.set('marketplaceIds', UK_MARKETPLACE_ID);
    const res = await options.http.request('amazon', { url, method, headers: headers(access) });
    if (res.status === 403) {
      await res.body?.cancel();
      throw new ProviderRejected('amazon', 'http_403');
    }
    return spJson(res);
  };

  const requestReport: AmazonAdapter['requestReport'] = async (access, type, from) => {
    const res = await options.http.request('amazon', {
      url: new URL('reports/2021-06-30/reports', api),
      method: 'POST',
      headers: { ...headers(access), 'content-type': 'application/json' },
      body: JSON.stringify({
        reportType: type,
        marketplaceIds: [UK_MARKETPLACE_ID],
        ...(from === undefined ? {} : { dataStartTime: from.toISOString() }),
      }),
    });
    return ReportCreatedV1.parse(await spJson(res)).reportId;
  };

  const reportState: AmazonAdapter['reportState'] = async (access, reportId) => {
    const id = encodeURIComponent(reportId);
    const report = ReportV1.parse(
      await get(access, new URL(`reports/2021-06-30/reports/${id}`, api)),
    );
    switch (report.processingStatus) {
      case 'CANCELLED':
        return { state: 'none' };
      case 'FATAL':
        return { state: 'failed' };
      case 'DONE':
        return report.reportDocumentId === undefined
          ? { state: 'failed' }
          : { state: 'ready', documentId: report.reportDocumentId };
      default:
        return { state: 'waiting' };
    }
  };

  const downloadReport = async (access: AccessToken, documentId: string) => {
    const id = encodeURIComponent(documentId);
    const document = ReportDocumentV1.parse(
      await get(access, new URL(`reports/2021-06-30/documents/${id}`, api)),
    );
    // A link signed by Amazon: our access token is not for that host and is never sent to it.
    const res = await options.http.request('amazon', {
      url: document.url,
      timeoutMs: DOCUMENT_TIMEOUT_MS,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderUnavailable('amazon', res.status);
    }
    return { res, gzip: document.compressionAlgorithm === 'GZIP' };
  };

  const patchQuantity: AmazonAdapter['patchQuantity'] = async (access, sellerId, level) => {
    const url = new URL(
      `listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(level.sku)}`,
      api,
    );
    url.searchParams.set('marketplaceIds', UK_MARKETPLACE_ID);
    const res = await options.http.request('amazon', {
      url,
      method: 'PATCH',
      headers: { ...headers(access), 'content-type': 'application/json' },
      body: JSON.stringify({ productType: 'PRODUCT', patches: [quantityPatch(level)] }),
    });
    const body = ListingsPatchV1.parse(await spJson(res));
    return body.status === 'ACCEPTED'
      ? { accepted: true }
      : { refused: issueCode(body.issues?.[0]?.code ?? body.status) };
  };

  return {
    provider: 'amazon',

    async authenticate(credential) {
      const t = await token({ grant_type: 'refresh_token', refresh_token: credential.reveal() });
      return { token: new Secret(t.access_token), expiresAt: expiry(t.expires_in) };
    },

    async exchangeCode(code) {
      const t = await token({ grant_type: 'authorization_code', code });
      if (t.refresh_token === undefined) throw new AuthFailed('amazon', true);
      return {
        token: new Secret(t.access_token),
        expiresAt: expiry(t.expires_in),
        refreshToken: new Secret(t.refresh_token),
        refreshTokenExpiresAt: null,
      };
    },

    async sellsInUk(access) {
      const url = new URL('sellers/v1/marketplaceParticipations', api);
      const { payload } = ParticipationsV1.parse(await get(access, url));
      return payload.some(
        (p) => p.marketplace.id === UK_MARKETPLACE_ID && p.participation.isParticipating,
      );
    },

    async isSeller(access, sellerId) {
      const url = new URL(`listings/2021-08-01/items/${encodeURIComponent(sellerId)}`, api);
      url.searchParams.set('marketplaceIds', UK_MARKETPLACE_ID);
      url.searchParams.set('pageSize', '1');
      const res = await options.http.request('amazon', { url, headers: headers(access) });
      if ([400, 403, 404].includes(res.status)) {
        await res.body?.cancel();
        return false;
      }
      await spJson(res);
      return true;
    },

    async ordersUpdatedSince(access, since, page): Promise<Page<ChannelOrder>> {
      const url = new URL('orders/2026-01-01/orders', api);
      url.searchParams.set('marketplaceIds', UK_MARKETPLACE_ID);
      url.searchParams.set('lastUpdatedAfter', since.toISOString());
      url.searchParams.set('maxResultsPerPage', String(options.pageSize ?? 100));
      url.searchParams.set('includedData', ORDER_DATA);
      if (page !== undefined) url.searchParams.set('paginationToken', page);
      const { orders, setAside, next } = parseAmazonOrderPage(await get(access, url));
      return { items: orders, next, setAside };
    },

    listingsApi(page) {
      if (page === undefined) return AMAZON_APIS.createReport;
      if (page.startsWith('report:')) return AMAZON_APIS.getReport;
      return open?.page === page ? AMAZON_APIS.reportRows : AMAZON_APIS.getReportDocument;
    },

    /**
     * CAT-5: the listings report, as pages a scan can stop at and go on from:
     * - none: asks Amazon for a new report;
     * - `report:<id>`: is it ready? Until it is, the same page again a minute later;
     * - `rows:<n>:<document>`: the next rows from row n. The document is downloaded once per run.
     */
    async listListings(access, page): Promise<Page<ListingInfo>> {
      if (page === undefined) {
        const reportId = await requestReport(access, 'GET_MERCHANT_LISTINGS_ALL_DATA');
        return { items: [], next: `report:${reportId}`, waitMs: REPORT_WAIT_MS };
      }
      if (page.startsWith('report:')) {
        const report = await reportState(access, page.slice('report:'.length));
        // Amazon cancels a report that has no data: a seller with no listings yet.
        if (report.state === 'none') return { items: [], next: undefined };
        if (report.state === 'failed') throw new ProviderRejected('amazon', 'report_failed');
        if (report.state === 'waiting') return { items: [], next: page, waitMs: REPORT_WAIT_MS };
        return { items: [], next: `rows:0:${report.documentId}` };
      }
      const [, row = '0', documentId = ''] = /^rows:(\d+):(.+)$/.exec(page) ?? [];
      if (documentId === '') throw new ProviderRejected('amazon', 'report_page');
      if (open?.page !== page) {
        await close();
        const { res, gzip } = await downloadReport(access, documentId);
        open = { page, report: openListingsReport(res, { gzip, skip: Number(row) }) };
      }
      const { items, rows, done } = await open.report.read(REPORT_ROWS);
      if (done) {
        open = undefined;
        return { items, next: undefined };
      }
      const next = `rows:${String(Number(row) + rows)}:${documentId}`;
      open = { page: next, report: open.report };
      return { items, next };
    },

    requestReport,
    reportState,

    async readReport(access, documentId) {
      const { res, gzip } = await downloadReport(access, documentId);
      return readReportText(res, gzip);
    },

    close,

    patchQuantity,

    async confirmShipment(access, shipment) {
      const id = encodeURIComponent(shipment.orderId);
      const res = await options.http.request('amazon', {
        url: new URL(`orders/v0/orders/${id}/shipmentConfirmation`, api),
        method: 'POST',
        headers: { ...headers(access), 'content-type': 'application/json' },
        body: JSON.stringify({
          marketplaceId: UK_MARKETPLACE_ID,
          packageDetail: {
            packageReferenceId: shipment.packageReferenceId,
            carrierCode: CARRIER_CODES[shipment.carrier],
            trackingNumber: shipment.trackingNumber,
            shipDate: shipment.shippedAt,
            orderItems: shipment.items.map((i) => ({
              orderItemId: i.orderItemId,
              quantity: i.quantity,
            })),
          },
        }),
      });
      // 204 with no body; a refusal is read as any other answer.
      await spJson(res);
    },

    async shipmentConfirmed(access, orderId, trackingNumber) {
      const url = new URL(`orders/2026-01-01/orders/${encodeURIComponent(orderId)}`, api);
      url.searchParams.set('includedData', 'PACKAGES');
      const { order } = OrderPackagesV1.parse(await get(access, url));
      return (order.packages ?? []).some((p) => p.trackingNumber === trackingNumber);
    },

    async mayAskForReview(access, orderId) {
      const body = await solicitation(access, 'GET', encodeURIComponent(orderId));
      return ReviewActionsV1.parse(body)._links.actions.some((a) => a.name === REVIEW_ACTION);
    },

    async askForReview(access, orderId) {
      const id = encodeURIComponent(orderId);
      await solicitation(access, 'POST', `${id}/solicitations/${REVIEW_ACTION}`);
    },

    async submitStockFeed(access, sellerId, levels, call) {
      const contentType = 'application/json; charset=UTF-8';
      const document = await call(AMAZON_APIS.createFeedDocument, async () =>
        FeedDocumentCreatedV1.parse(
          await spJson(
            await options.http.request('amazon', {
              url: new URL('feeds/2021-06-30/documents', api),
              method: 'POST',
              headers: { ...headers(access), 'content-type': 'application/json' },
              body: JSON.stringify({ contentType }),
            }),
          ),
        ),
      );
      // To the link Amazon signed: our access token is not for that host and is never sent to it.
      await call(AMAZON_APIS.uploadFeed, async () => {
        const res = await options.http.request('amazon', {
          url: document.url,
          method: 'PUT',
          headers: { 'content-type': contentType },
          body: JSON.stringify(listingsFeed(sellerId, levels)),
        });
        await res.body?.cancel();
        if (!res.ok) throw new ProviderUnavailable('amazon', res.status);
      });
      const { feedId } = await call(AMAZON_APIS.createFeed, async () =>
        FeedCreatedV1.parse(
          await spJson(
            await options.http.request('amazon', {
              url: new URL('feeds/2021-06-30/feeds', api),
              method: 'POST',
              headers: { ...headers(access), 'content-type': 'application/json' },
              body: JSON.stringify({
                feedType: 'JSON_LISTINGS_FEED',
                marketplaceIds: [UK_MARKETPLACE_ID],
                inputFeedDocumentId: document.feedDocumentId,
              }),
            }),
          ),
        ),
      );
      return feedId;
    },

    async stockFeedResult(access, feedId, levels, call) {
      const feed = await call(AMAZON_APIS.getFeed, async () =>
        FeedV1.parse(
          await get(access, new URL(`feeds/2021-06-30/feeds/${encodeURIComponent(feedId)}`, api)),
        ),
      );
      if (feed.processingStatus === 'IN_QUEUE' || feed.processingStatus === 'IN_PROGRESS') {
        return { processing: true };
      }
      const all = (code: string): WriteResult => ({
        accepted: [],
        refused: levels.map((l) => ({ sku: l.sku, code })),
      });
      if (feed.processingStatus !== 'DONE') {
        return all(`amazon.feed_${feed.processingStatus.toLowerCase()}`);
      }
      const resultId = feed.resultFeedDocumentId;
      if (resultId === undefined) return all('amazon.feed_no_result');
      const document = await call(AMAZON_APIS.getFeedDocument, async () =>
        FeedDocumentV1.parse(
          await get(
            access,
            new URL(`feeds/2021-06-30/documents/${encodeURIComponent(resultId)}`, api),
          ),
        ),
      );
      const report = await call(AMAZON_APIS.downloadFeedResult, async () => {
        const res = await options.http.request('amazon', { url: document.url });
        if (!res.ok || res.body === null) {
          await res.body?.cancel();
          throw new ProviderUnavailable('amazon', res.status);
        }
        const body =
          document.compressionAlgorithm === 'GZIP'
            ? new Response(res.body.pipeThrough(new DecompressionStream('gzip')))
            : res;
        return FeedResultV1.parse(await readJson('amazon', body));
      });
      // Message n is the n-th level (listingsFeed); an error on it refuses that SKU alone.
      const refusedAt = new Map<number, string>();
      for (const issue of report.issues ?? []) {
        if (issue.severity.toUpperCase() === 'ERROR' && !refusedAt.has(issue.messageId)) {
          refusedAt.set(issue.messageId, issueCode(issue.code));
        }
      }
      const accepted: string[] = [];
      const refused: { sku: string; code: string }[] = [];
      levels.forEach((level, i) => {
        const code = refusedAt.get(i + 1);
        if (code === undefined) accepted.push(level.sku);
        else refused.push({ sku: level.sku, code });
      });
      return { accepted, refused };
    },

    async financeTransactions(access, which, page) {
      return parseAmazonTransactions(
        await finances(access, '2024-06-19/transactions', {
          ...('payoutRef' in which
            ? {
                relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID',
                relatedIdentifierValue: which.payoutRef,
              }
            : {
                postedAfter: which.from.toISOString(),
                postedBefore: which.to.toISOString(),
              }),
          ...(page === undefined ? {} : { nextToken: page }),
        }),
      );
    },

    async financePayouts(access, which, page) {
      return parseAmazonPayouts(
        await finances(access, 'v0/financialEventGroups', {
          MaxResultsPerPage: '100',
          FinancialEventGroupStartedAfter: which.from.toISOString(),
          FinancialEventGroupStartedBefore: which.to.toISOString(),
          ...(page === undefined ? {} : { NextToken: page }),
        }),
      );
    },

    async pushStock(access, levels: readonly StockLevel[]): Promise<WriteResult> {
      const sellerId = options.sellerId;
      if (sellerId === undefined) throw new Error('pushStock needs the seller ID');
      const accepted: string[] = [];
      const refused: { sku: string; code: string }[] = [];
      for (const level of levels) {
        const out = await patchQuantity(access, sellerId, level);
        if ('accepted' in out) accepted.push(level.sku);
        else refused.push({ sku: level.sku, code: out.refused });
      }
      return { accepted, refused };
    },
  };
}
