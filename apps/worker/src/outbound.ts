import type { TenantContext } from '@omnibridge/core';
import type { Logger } from '@omnibridge/logger';
import { AMAZON_BATCH_MAX } from '@omnibridge/db';
import { AMAZON_APIS, type AmazonAdapter } from '@omnibridge/provider-amazon';
import {
  ProviderPending,
  ProviderRejected,
  runOutboundSend,
  TRACKING_RETRY,
  type AccessToken,
  type ChannelAdapter,
  type OutboundOperation,
  type OutboundPorts,
  type OutboundResult,
} from '@omnibridge/provider-kit';
import {
  outboundRecoverJob,
  type JobHandler,
  type JobQueue,
  type OutboundQueue,
  type PhasedHandler,
} from '@omnibridge/queue';
import { WEBSITE_ORDER_ID_MAX, WebsiteShipmentSchema } from '@omnibridge/contract';
import { WEBSITE_RETRY, type WebsiteAdapter } from '@omnibridge/provider-website';
import { z } from 'zod';

/** A stock push: SKUs and whole quantities only (invariant 7a), at most 50 per write. */
const StockPush = z
  .object({
    levels: z
      .array(z.object({ sku: z.string().min(1).max(200), quantity: z.number().int().min(0) }))
      .min(1)
      .max(50),
  })
  .strict();
type StockPushPayload = z.infer<typeof StockPush>;

/** WEB-4: a shipment for the website: the carrier, service, tracking numbers and when (IDs only). */
const Shipment = z
  .object({
    externalOrderId: z.string().min(1).max(WEBSITE_ORDER_ID_MAX),
    shipment: WebsiteShipmentSchema,
  })
  .strict();

type StockAdapter = Pick<ChannelAdapter, 'authenticate' | 'pushStock'>;

/** ADR-104 4: an Amazon stock write, as many levels as the stock engine joined into it. */
const AmazonStockPush = z
  .object({
    levels: z
      .array(z.object({ sku: z.string().min(1).max(200), quantity: z.number().int().min(0) }))
      .min(1)
      .max(AMAZON_BATCH_MAX),
  })
  .strict();

/** What the attempt that sent the feed kept: Amazon's feed ID and when (IDs only, 7a). */
const FeedProgress = z
  .object({ feed_id: z.string().min(1).max(200), submitted_at: z.iso.datetime() })
  .strict();

/** INV-8: the SKUs of a write Amazon has answered so far, each with its refusal if it had one. */
const PatchProgress = z
  .object({
    patched: z.array(
      z.object({ sku: z.string().min(1).max(200), refused: z.string().min(1).optional() }).strict(),
    ),
  })
  .strict();

const AmazonStockProgress = z.union([FeedProgress, PatchProgress]);

/** ADR-104 4: up to this many levels go one patchListingsItem each; more go as one feed. */
export const AMAZON_PATCH_MAX = 20;
/** How long after sending a feed, or finding it still processing, it is looked at again. */
export const AMAZON_FEED_CHECK_MS = 60_000;
/** A feed Amazon has not finished after this long is given up: every SKU is Sync failed (INV-8). */
export const AMAZON_FEED_PATIENCE_MS = 2 * 60 * 60_000;

/** The Amazon calls the outbound path makes. */
export type AmazonWrites = Pick<
  AmazonAdapter,
  | 'authenticate'
  | 'patchQuantity'
  | 'submitStockFeed'
  | 'stockFeedResult'
  | 'confirmShipment'
  | 'shipmentConfirmed'
>;

/**
 * TRK-1 (T-1801): an Amazon shipment confirmation: the order, its package reference, the order
 * items this label carries, the tracking number, the carrier and when (IDs and numbers only, 7a).
 */
const ShipmentConfirmation = z
  .object({
    orderId: z.string().min(1).max(200),
    packageReferenceId: z.string().regex(/^[1-9][0-9]{0,18}$/),
    items: z
      .array(
        z
          .object({ orderItemId: z.string().min(1).max(200), quantity: z.number().int().min(1) })
          .strict(),
      )
      .min(1)
      .max(500),
    trackingNumber: z.string().min(1).max(100),
    carrier: z.enum(['evri', 'dpd']),
    shippedAt: z.iso.datetime(),
  })
  .strict();

/** EBAY-7: a stock write to listings Trading manages: item ID, and SKU for a variation. */
const TradingStockPush = z
  .object({
    levels: z
      .array(
        z
          .object({
            sku: z.string().min(1).max(200),
            itemId: z.string().min(1).max(200),
            quantity: z.number().int().min(0),
            variation: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(4),
  })
  .strict();

/**
 * TRK-1, SHP-8: an eBay shipping fulfilment: the order, the line items this label carries, the
 * tracking number and when (IDs and numbers only, invariant 7a).
 */
const Fulfilment = z
  .object({
    orderId: z.string().min(1).max(200),
    lineItems: z
      .array(
        z
          .object({ lineItemId: z.string().min(1).max(200), quantity: z.number().int().min(1) })
          .strict(),
      )
      .min(1)
      .max(500),
    trackingNumber: z.string().min(1).max(100),
    carrier: z.enum(['evri', 'dpd']),
    shippedAt: z.iso.datetime(),
  })
  .strict();

/** The eBay calls the outbound path makes. */
export type EbayWrites = StockAdapter & {
  createShippingFulfilment(
    access: AccessToken,
    fulfilment: z.infer<typeof Fulfilment>,
  ): Promise<{ fulfilmentId: string | null }>;
  shippingFulfilments(
    access: AccessToken,
    orderId: string,
  ): Promise<{ fulfilmentId: string | null; trackingNumber: string | null }[]>;
  pushTradingStock(
    access: AccessToken,
    levels: z.infer<typeof TradingStockPush>['levels'],
  ): Promise<{ accepted: readonly string[]; refused: readonly { sku: string; code: string }[] }>;
};

/**
 * INV-8, T-1503: a stock write's result names each SKU, so a write carrying several listings
 * marks only the refused ones Sync failed. SKUs and stable codes only, never a provider message.
 */
function stockResult(result: {
  accepted: readonly string[];
  refused: readonly { sku: string; code: string }[];
}): { accepted: string[]; refused: { sku: string; code: string }[] } {
  return {
    accepted: [...result.accepted],
    refused: result.refused.map((r) => ({ sku: r.sku, code: r.code })),
  };
}

/** A stock push to one channel: the adapter is built when a write needs it (app secrets then). */
function stockPush(
  operation: string,
  provider: 'ebay' | 'website',
  api: string,
  adapter: () => Promise<StockAdapter>,
  more: Pick<
    OutboundOperation<unknown>,
    'authApi' | 'retry' | 'deadLetterAlert' | 'revisionGuard'
  > = {},
): OutboundOperation<StockPushPayload> {
  return {
    operation,
    provider,
    api,
    ...more,
    payload: StockPush,
    authenticate: async (credential) => (await adapter()).authenticate(credential),
    send: async (token, payload, write) => {
      const result = await (await adapter()).pushStock(token, payload.levels, write.id);
      return stockResult(result);
    },
  };
}

/**
 * T-1801 (ADR-104 4, INV-8): an Amazon stock write, merchant-fulfilled listings only (the stock
 * engine never queues an FBA one). Up to 20 levels go one patchListingsItem each; more go as one
 * JSON_LISTINGS_FEED, which Amazon processes over some minutes: the write then waits, with no
 * attempt spent, and is looked at every minute until Amazon has a result per SKU. Every call is
 * admitted and counted on its own (RL-1, RL-5). A SKU Amazon has answered is never sent again by
 * the same write; one whose answer was lost is, which changes nothing on Amazon.
 */
function amazonStockPush(
  amazon: NonNullable<Parameters<typeof outboundOperations>[0]['amazon']>,
  now: () => Date,
): OutboundOperation<z.infer<typeof AmazonStockPush>> {
  const later = () => new Date(now().getTime() + AMAZON_FEED_CHECK_MS);
  return {
    operation: 'amazon.stock_push',
    provider: 'amazon',
    api: AMAZON_APIS.listings,
    authApi: AMAZON_APIS.lwa,
    governsCalls: true,
    payload: AmazonStockPush,
    authenticate: async (credential) => (await amazon.adapter()).authenticate(credential),
    send: async (token, payload, write) => {
      const adapter = await amazon.adapter();
      const sellerId = await amazon.sellerId(write.workspaceId, write.channelAccountId);
      // The gate lets no write through for an account without its seller; never guess one.
      if (sellerId === undefined) throw new ProviderRejected('amazon', 'amazon.no_seller');
      const before =
        write.progress === null ? undefined : AmazonStockProgress.parse(write.progress);
      const sent = before !== undefined && 'feed_id' in before ? before : undefined;
      if (sent === undefined && payload.levels.length <= AMAZON_PATCH_MAX) {
        // The seller's bucket holds 5: a longer write waits part way, and goes on from there.
        const patched = before !== undefined && 'patched' in before ? [...before.patched] : [];
        const answered = new Set(patched.map((p) => p.sku));
        for (const level of payload.levels) {
          if (answered.has(level.sku)) continue;
          const out = await write.call(AMAZON_APIS.listings, () =>
            adapter.patchQuantity(token, sellerId, level),
          );
          patched.push({
            sku: level.sku,
            ...('accepted' in out ? {} : { refused: out.refused }),
          });
          write.keep({ patched: [...patched] });
        }
        return {
          accepted: patched.flatMap((p) => (p.refused === undefined ? [p.sku] : [])),
          refused: patched.flatMap((p) =>
            p.refused === undefined ? [] : [{ sku: p.sku, code: p.refused }],
          ),
        };
      }
      if (sent === undefined) {
        const feedId = await adapter.submitStockFeed(token, sellerId, payload.levels, write.call);
        throw new ProviderPending('amazon', later(), {
          feed_id: feedId,
          submitted_at: now().toISOString(),
        });
      }
      const out = await adapter.stockFeedResult(token, sent.feed_id, payload.levels, write.call);
      if (!('processing' in out)) return stockResult(out);
      if (now().getTime() - Date.parse(sent.submitted_at) < AMAZON_FEED_PATIENCE_MS) {
        throw new ProviderPending('amazon', later(), sent);
      }
      return stockResult({
        accepted: [],
        refused: payload.levels.map((l) => ({ sku: l.sku, code: 'amazon.feed_timeout' })),
      });
    },
  };
}

/**
 * The provider writes M07 can send. M09 queues stock pushes through them; Amazon (seller id, M18)
 * and Amazon Ads (M19) add theirs with their modules.
 */
export function outboundOperations(adapters: {
  ebay: () => Promise<EbayWrites>;
  website: () => Promise<WebsiteAdapter>;
  amazon?: {
    adapter: () => Promise<AmazonWrites>;
    /** The seller the account authorised (AMZ-7), read when the write is sent. */
    sellerId(workspaceId: string, channelAccountId: string): Promise<string | undefined>;
  };
  now?: () => Date;
}): Readonly<Record<string, OutboundOperation<unknown>>> {
  const now = adapters.now ?? (() => new Date());
  const amazon = adapters.amazon;
  // WEB-5: website writes retry from 1 minute up to 24 hours, then dead-letter with one alert.
  const website = { retry: WEBSITE_RETRY, deadLetterAlert: 'website.delivery_failed' };
  return {
    ...(amazon === undefined
      ? {}
      : {
          'amazon.stock_push': amazonStockPush(amazon, now),
          // TRK-1, AMZ-14: a label's tracking on Amazon, through TRK-2's schedule; then the dead
          // letter an admin can re-send. Own labels have no Buy Shipping cover, so it must arrive.
          'amazon.shipment_confirmation': {
            operation: 'amazon.shipment_confirmation',
            provider: 'amazon',
            api: AMAZON_APIS.confirmShipment,
            authApi: AMAZON_APIS.lwa,
            retry: TRACKING_RETRY,
            payload: ShipmentConfirmation,
            authenticate: async (credential) => (await amazon.adapter()).authenticate(credential),
            // ADR-090 (2): after a lost answer Amazon may hold the package already; the order's
            // packages say so, and it is never confirmed twice.
            beforeRetry: {
              api: AMAZON_APIS.getOrder,
              check: async (token, payload) =>
                (await (
                  await amazon.adapter()
                ).shipmentConfirmed(token, payload.orderId, payload.trackingNumber))
                  ? { confirmed: true }
                  : undefined,
            },
            send: async (token, payload) => {
              await (await amazon.adapter()).confirmShipment(token, payload);
              return { confirmed: true };
            },
          } satisfies OutboundOperation<z.infer<typeof ShipmentConfirmation>>,
        }),
    // EBAY-9: every eBay stock write is a revision of its listing, counted before the send.
    'ebay.stock_push': stockPush('ebay.stock_push', 'ebay', 'sell.inventory', adapters.ebay, {
      authApi: 'identity.user_token',
      revisionGuard: true,
    }),
    'website.stock_push': stockPush(
      'website.stock_push',
      'website',
      'omnibridge.stock',
      adapters.website,
      website,
    ),
    // EBAY-7: the same for a listing the Inventory API does not manage, through Trading's
    // ReviseInventoryStatus: counted as a Trading call and as a revision before it is sent.
    'ebay.trading_stock_push': {
      operation: 'ebay.trading_stock_push',
      provider: 'ebay',
      api: 'trading',
      authApi: 'identity.user_token',
      revisionGuard: true,
      payload: TradingStockPush,
      authenticate: async (credential) => (await adapters.ebay()).authenticate(credential),
      send: async (token, payload) => {
        const result = await (await adapters.ebay()).pushTradingStock(token, payload.levels);
        return stockResult(result);
      },
    } satisfies OutboundOperation<z.infer<typeof TradingStockPush>>,
    // TRK-1, RL-2: a label's tracking on eBay. The governor reserves the eBay budget before the
    // send; TRK-2's schedule, then the dead letter an admin can re-send.
    'ebay.shipping_fulfilment': {
      operation: 'ebay.shipping_fulfilment',
      provider: 'ebay',
      api: 'sell.fulfillment',
      authApi: 'identity.user_token',
      retry: TRACKING_RETRY,
      payload: Fulfilment,
      authenticate: async (credential) => (await adapters.ebay()).authenticate(credential),
      // ADR-090 (2): after a lost answer eBay may hold it already; never upload it twice.
      beforeRetry: {
        api: 'sell.fulfillment',
        check: async (token, payload) => {
          const held = await (await adapters.ebay()).shippingFulfilments(token, payload.orderId);
          const found = held.find((f) => f.trackingNumber === payload.trackingNumber);
          return found === undefined ? undefined : { fulfilment_id: found.fulfilmentId };
        },
      },
      send: async (token, payload) => {
        const { fulfilmentId } = await (
          await adapters.ebay()
        ).createShippingFulfilment(token, payload);
        return { fulfilment_id: fulfilmentId };
      },
    } satisfies OutboundOperation<z.infer<typeof Fulfilment>>,
    // WEB-4, TRK-1: M12 queues one when a website order ships; nothing of eBay ever goes (WEB-6).
    // A tracking push: TRK-2's schedule in place of WEB-5's day of retries, with WEB-5's alert.
    'website.shipment': {
      operation: 'website.shipment',
      provider: 'website',
      api: 'omnibridge.shipment',
      ...website,
      retry: TRACKING_RETRY,
      payload: Shipment,
      authenticate: async (credential) => (await adapters.website()).authenticate(credential),
      send: async (token, payload, write) => {
        await (
          await adapters.website()
        ).pushShipment(token, payload.externalOrderId, payload.shipment, write.id);
        return { accepted: 1 };
      },
    } satisfies OutboundOperation<z.infer<typeof Shipment>>,
  };
}

/**
 * outbound.send (T-0702: SAFE-2, SAFE-3, INT-2). The whole send runs in `prepare`, in short
 * transactions of its own and never one across the provider call (invariant 3).
 */
export function outboundSendHandler(deps: {
  ports: OutboundPorts;
  operations: Readonly<Record<string, OutboundOperation<unknown>>>;
  /**
   * INV-8 (T-0901): told once a write is settled (sent or given up), in a short transaction of
   * its own, so the stock engine records the quantity sent or sets Sync failed.
   */
  settled?: (ctx: TenantContext, writeId: string) => Promise<void>;
  logger: Logger;
}): PhasedHandler<{ write_id: string }, OutboundResult> {
  return {
    prepare: async (job) => {
      const result = await runOutboundSend(deps.ports, deps.operations, {
        workspaceId: job.envelope.workspace_id,
        writeId: job.payload.write_id,
      });
      deps.logger.info(
        {
          event: 'outbound.result',
          workspaceId: job.envelope.workspace_id,
          channelAccountId: job.envelope.channel_account_id,
          status: Object.keys(result)[0],
        },
        'outbound write handled',
      );
      return result;
    },
    commit: async (job, result) => {
      // A retry after a failed commit finds the write already settled (skipped): tell it again,
      // the hook is idempotent.
      const settled =
        'sent' in result ||
        'failed' in result ||
        ('skipped' in result && (result.skipped === 'sent' || result.skipped === 'failed'));
      if (settled) await deps.settled?.(job.ctx, job.payload.write_id);
      return result;
    },
  };
}

/** outbound.recover: stale claims and writes whose switch is now off are sent again. */
export function outboundRecoverHandler(deps: {
  outbound: Pick<OutboundQueue, 'recover'>;
  maintenance: (ctx: Parameters<OutboundQueue['recover']>[0]) => Promise<{ on: boolean }>;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => {
    const { on } = await deps.maintenance(ctx);
    return { recovered: await deps.outbound.recover(ctx, { maintenance: on }) };
  };
}

/** Every ten minutes: one outbound.recover job per workspace. */
export async function sweepOutboundRecover({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const slot = new Date(Math.floor(now.getTime() / 600_000) * 600_000).toISOString().slice(0, 16);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(outboundRecoverJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `outbound.recover:${slot}`,
      payload: {},
    });
  }
  return ids.length;
}
