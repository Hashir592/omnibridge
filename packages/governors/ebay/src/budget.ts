/**
 * The eBay governor's shared daily budget (RL-2, EBAY-8, invariant 16): every worker call reserves
 * its calls in db-main before it is sent, per API and US Pacific day, app-wide. A separate code
 * path from the Amazon governor: no shared code, no retry helper (RL-3). eBay is never retried on
 * 429 here: the budget is the limit.
 */
import { providerDay, type TenantContext } from '@omnibridge/core';

/**
 * Daily call limits per API: eBay's published defaults for a new application (developer.ebay.com,
 * API call limits). M15 replaces them with getRateLimits, read hourly (EBAY-8).
 */
export const EBAY_DAILY_CAPS: Readonly<Record<string, number>> = {
  'identity.user_token': 50_000,
  'identity.app_token': 50_000,
  'sell.fulfillment': 100_000,
  'sell.inventory': 2_000_000,
  // EBAY-6: Trading's 5,000 a day (ReviseInventoryStatus, GetMyeBaySelling, GetUser,
  // GetFeedback, RespondToFeedback).
  trading: 5_000,
  // EBAY-8: the hourly limits read itself; a ceiling until eBay's own figure is read.
  'developer.analytics': 5_000,
  // EBAY-1 (ADR-123): which shop signed in, once per sign-in; a ceiling until eBay's own is read.
  'commerce.identity': 5_000,
  // CS-1: a ceiling until eBay's own figure is read.
  'commerce.message': 5_000,
  // EBAY-6 (HLT-2): eBay's hard limit on seller standards, for the whole app.
  'sell.analytics': 100,
  // EBAY-6 (FEE-1): fees and payouts, a ceiling until eBay's own figure is read.
  'sell.finances': 5_000,
  // ADR-108 (5): making a signing key, about once in three years.
  'developer.key_management': 50,
};

/** EBAY-8: eBay's API (context and name, as getRateLimits reports it) for each budget name. */
const BUDGET_APIS: Readonly<Record<string, string>> = {
  'sell.inventory': 'sell.inventory',
  'sell.fulfillment': 'sell.fulfillment',
  'tradingapi.tradingapi': 'trading',
  'developer.analytics': 'developer.analytics',
  'commerce.identity': 'commerce.identity',
  'commerce.message': 'commerce.message',
  'sell.analytics': 'sell.analytics',
  'sell.finances': 'sell.finances',
};

/**
 * F-M15-end-03: the resources OmniBridge calls, per budget API, as getRateLimits names them
 * (Trading lists each call; REST names are dotted context and name). Checked live at M22.
 */
const CALLED_RESOURCES: Readonly<Record<string, ReadonlySet<string>>> = {
  trading: new Set([
    'ReviseInventoryStatus',
    'GetMyeBaySelling',
    'GetUser',
    'GetFeedback',
    'RespondToFeedback',
  ]),
  'sell.inventory': new Set(['sell.inventory', 'sell.inventory.bulk']),
  'sell.fulfillment': new Set(['sell.fulfillment', 'sell.fulfillment.order']),
  'developer.analytics': new Set(['developer.analytics', 'developer.analytics.rate_limit']),
  'commerce.identity': new Set(['commerce.identity', 'commerce.identity.user']),
  'commerce.message': new Set(['commerce.message', 'commerce.message.conversation']),
  'sell.analytics': new Set(['sell.analytics', 'sell.analytics.seller_standards_profile']),
  'sell.finances': new Set(['sell.finances', 'sell.finances.transaction', 'sell.finances.payout']),
};

/**
 * F-M07-T0702-02, F-M15-end-03: the day's cap per budget API from getRateLimits: the smallest
 * daily limit of the resources OmniBridge calls, so none of them can pass eBay's own, and a call
 * OmniBridge never makes cannot lower it. An API none of whose reported resources OmniBridge
 * knows takes the smallest of them all (the safe side). APIs eBay did not report keep their
 * stored cap.
 */
export function capsFromRates(
  rates: readonly {
    apiContext: string;
    apiName: string;
    limit: number;
    timeWindowS: number;
    resource: string;
  }[],
): Record<string, number> {
  const all: Record<string, number> = {};
  const called: Record<string, number> = {};
  for (const r of rates) {
    if (r.timeWindowS !== 86_400) continue;
    const api = BUDGET_APIS[`${r.apiContext}.${r.apiName}`];
    if (api === undefined || r.limit < 1) continue;
    all[api] = Math.min(all[api] ?? r.limit, r.limit);
    if (CALLED_RESOURCES[api]?.has(r.resource) === true) {
      called[api] = Math.min(called[api] ?? r.limit, r.limit);
    }
  }
  const caps: Record<string, number> = {};
  for (const [api, limit] of Object.entries(all)) caps[api] = called[api] ?? limit;
  return caps;
}

/** EBAY-8: non-urgent work stops at 80% of a cap, everything at 95%. */
export const EBAY_THRESHOLDS = { nonUrgentPercent: 80, hardPercent: 95 } as const;

/** db-main app.ebay_budget_daily through app.ebay_budget_reserve, in the caller's tenant context. */
export interface EbayBudgetStore {
  reserve(
    ctx: TenantContext,
    input: {
      channelAccountId: string;
      api: string;
      day: string;
      n: number;
      cap: number;
      percent: 80 | 95;
      now: Date;
    },
  ): Promise<{ reserved: boolean; calls: number; cap: number }>;
  /** One call that belongs to no seller's account; false when the day's limit is reached. */
  reserveApp(input: { api: string; day: string; cap: number; now: Date }): Promise<boolean>;
}

export type EbayReservation =
  | { ok: true; calls: number; cap: number; crossedNonUrgent: boolean }
  | { ok: false; calls: number; cap: number; retryAt: Date };

/** A refused reservation is tried again after this; a new Pacific day frees the budget. */
const RETRY_MS = 60 * 60_000;

export class EbayGovernor {
  readonly #store: EbayBudgetStore;
  readonly #caps: Readonly<Record<string, number>>;
  readonly #now: () => Date;

  constructor(
    store: EbayBudgetStore,
    caps: Readonly<Record<string, number>> = EBAY_DAILY_CAPS,
    now: () => Date = () => new Date(),
  ) {
    this.#store = store;
    this.#caps = caps;
    this.#now = now;
  }

  /** Reserves `n` calls (default 1) of `api` before they are sent. Refused: send nothing. */
  async reserve(
    ctx: TenantContext,
    input: { channelAccountId: string; api: string; urgent: boolean; n?: number },
  ): Promise<EbayReservation> {
    const cap = this.#caps[input.api];
    if (cap === undefined) throw new Error(`eBay API ${input.api} has no daily cap configured`);
    const n = input.n ?? 1;
    const now = this.#now();
    const percent = input.urgent ? EBAY_THRESHOLDS.hardPercent : EBAY_THRESHOLDS.nonUrgentPercent;
    const result = await this.#store.reserve(ctx, {
      channelAccountId: input.channelAccountId,
      api: input.api,
      day: providerDay('ebay', now),
      n,
      cap,
      percent,
      now,
    });
    if (!result.reserved) {
      return {
        ok: false,
        calls: result.calls,
        cap: result.cap,
        retryAt: new Date(now.getTime() + RETRY_MS),
      };
    }
    const limit = result.cap * EBAY_THRESHOLDS.nonUrgentPercent;
    return {
      ok: true,
      calls: result.calls,
      cap: result.cap,
      crossedNonUrgent: (result.calls - n) * 100 < limit && result.calls * 100 >= limit,
    };
  }

  /** Reserves one call the app makes for itself (ADR-108 5). False: send nothing. */
  reserveApp(api: string): Promise<boolean> {
    const cap = this.#caps[api];
    if (cap === undefined) throw new Error(`eBay API ${api} has no daily cap configured`);
    const now = this.#now();
    return this.#store.reserveApp({ api, day: providerDay('ebay', now), cap, now });
  }
}
