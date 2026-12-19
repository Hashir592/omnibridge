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
import { openListingsReport, type ListingsReport } from './listings-report.ts';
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
    /** Stops a report download a scan did not read to its end. */
    close(): Promise<void>;
  };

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
        const res = await options.http.request('amazon', {
          url: new URL('reports/2021-06-30/reports', api),
          method: 'POST',
          headers: { ...headers(access), 'content-type': 'application/json' },
          body: JSON.stringify({
            reportType: 'GET_MERCHANT_LISTINGS_ALL_DATA',
            marketplaceIds: [UK_MARKETPLACE_ID],
          }),
        });
        const { reportId } = ReportCreatedV1.parse(await spJson(res));
        return { items: [], next: `report:${reportId}`, waitMs: REPORT_WAIT_MS };
      }
      if (page.startsWith('report:')) {
        const id = encodeURIComponent(page.slice('report:'.length));
        const report = ReportV1.parse(
          await get(access, new URL(`reports/2021-06-30/reports/${id}`, api)),
        );
        // Amazon cancels a report that has no data: a seller with no listings yet.
        if (report.processingStatus === 'CANCELLED') return { items: [], next: undefined };
        if (report.processingStatus === 'FATAL' || report.processingStatus === 'DONE') {
          if (report.reportDocumentId === undefined || report.processingStatus === 'FATAL') {
            throw new ProviderRejected('amazon', 'report_failed');
          }
          return { items: [], next: `rows:0:${report.reportDocumentId}` };
        }
        return { items: [], next: page, waitMs: REPORT_WAIT_MS };
      }
      const [, row = '0', documentId = ''] = /^rows:(\d+):(.+)$/.exec(page) ?? [];
      if (documentId === '') throw new ProviderRejected('amazon', 'report_page');
      if (open?.page !== page) {
        await close();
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
        const gzip = document.compressionAlgorithm === 'GZIP';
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

    close,

    async pushStock(access, levels: readonly StockLevel[]): Promise<WriteResult> {
      if (options.sellerId === undefined) throw new Error('pushStock needs the seller ID');
      const seller = encodeURIComponent(options.sellerId);
      const accepted: string[] = [];
      const refused: { sku: string; code: string }[] = [];
      for (const level of levels) {
        const url = new URL(
          `listings/2021-08-01/items/${seller}/${encodeURIComponent(level.sku)}`,
          api,
        );
        url.searchParams.set('marketplaceIds', UK_MARKETPLACE_ID);
        const res = await options.http.request('amazon', {
          url,
          method: 'PATCH',
          headers: { ...headers(access), 'content-type': 'application/json' },
          body: JSON.stringify({
            productType: 'PRODUCT',
            patches: [
              {
                op: 'replace',
                path: '/attributes/fulfillment_availability',
                value: [{ fulfillment_channel_code: 'DEFAULT', quantity: level.quantity }],
              },
            ],
          }),
        });
        const body = ListingsPatchV1.parse(await spJson(res));
        if (body.status === 'ACCEPTED') accepted.push(level.sku);
        else
          refused.push({ sku: level.sku, code: `amazon.${body.issues?.[0]?.code ?? body.status}` });
      }
      return { accepted, refused };
    },
  };
}
