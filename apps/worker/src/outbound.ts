import type { TenantContext } from '@omnibridge/core';
import type { Logger } from '@omnibridge/logger';
import {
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
      const result = await (await adapter()).pushStock(token, payload.levels, write?.id);
      return stockResult(result);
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
}): Readonly<Record<string, OutboundOperation<unknown>>> {
  // WEB-5: website writes retry from 1 minute up to 24 hours, then dead-letter with one alert.
  const website = { retry: WEBSITE_RETRY, deadLetterAlert: 'website.delivery_failed' };
  return {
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
        ).pushShipment(token, payload.externalOrderId, payload.shipment, write?.id ?? '');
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
