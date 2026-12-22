import type { Provider } from '@omnibridge/core';

/** A call refused before it was sent: its host is not on this mode's allowlist (invariant 17). */
export class EgressRefused extends Error {
  constructor(provider: Provider, host: string) {
    super(`Provider ${provider} may not reach host ${host} in this mode`);
    this.name = 'EgressRefused';
  }
}

/**
 * The provider refused the credential (AMZ-12, EBAY-5). `revoked`: the token can never work again
 * (invalid_grant, a revocation), so the account is marked Needs re-authorisation at once;
 * otherwise it counts towards the 3-in-an-hour rule.
 */
export class AuthFailed extends Error {
  readonly provider: Provider;
  readonly revoked: boolean;

  constructor(provider: Provider, revoked: boolean) {
    super(`${provider}: authorisation ${revoked ? 'revoked' : 'failed'}`);
    this.name = 'AuthFailed';
    this.provider = provider;
    this.revoked = revoked;
  }
}

/**
 * The provider said slow down (429). `retryAfterMs` when it said how long; `daily` when a daily
 * cap is spent (eBay), so nothing more may go today. `limitPerSecond` from x-amzn-RateLimit-Limit.
 */
export class RateLimited extends Error {
  readonly provider: Provider;
  readonly retryAfterMs: number | undefined;
  readonly daily: boolean;
  readonly limitPerSecond: number | undefined;

  constructor(
    provider: Provider,
    options: { retryAfterMs?: number; daily?: boolean; limitPerSecond?: number } = {},
  ) {
    super(`${provider}: rate limited${options.daily === true ? ' for today' : ''}`);
    this.name = 'RateLimited';
    this.provider = provider;
    this.retryAfterMs = options.retryAfterMs;
    this.daily = options.daily ?? false;
    this.limitPerSecond = options.limitPerSecond;
  }
}

/**
 * The rate governor said wait (INT-2): an empty Amazon bucket, or eBay's spent budget. Nothing was
 * sent, and it is not the account's fault (INT-4).
 */
export class GovernorHeld extends RateLimited {
  readonly until: Date;

  constructor(provider: Provider, until: Date, options: { retryAfterMs: number; daily: boolean }) {
    super(provider, options);
    this.until = until;
  }
}

/**
 * INV-8 (ADR-104 4): the provider has the write and is still working on it, such as an Amazon
 * feed being processed. Not a failure: the write waits until `until` with no attempt spent, and
 * its next attempt is given `progress` (IDs only, invariant 7a) to look up the outcome.
 */
export class ProviderPending extends Error {
  readonly provider: Provider;
  readonly until: Date;
  readonly progress: Record<string, unknown>;

  constructor(provider: Provider, until: Date, progress: Record<string, unknown>) {
    super(`${provider} is still processing the write`);
    this.name = 'ProviderPending';
    this.provider = provider;
    this.until = until;
    this.progress = progress;
  }
}

/**
 * RL-4: every one of the carrier or website account's slots is taken. A governor wait, not a
 * failure (ADR-079 2): the work is tried again at `until` and no attempt is spent. A job turns it
 * into the queue's GovernorWait; an outbound write is deferred unattempted.
 */
export class SlotsFull extends RateLimited {
  readonly until: Date;

  constructor(provider: Provider, until: Date, now: Date = new Date()) {
    super(provider, { retryAfterMs: Math.max(0, until.getTime() - now.getTime()) });
    this.name = 'SlotsFull';
    this.until = until;
  }
}

/** The provider refused the request itself (e.g. Evri INVALID parcel): a stable code, no retry. */
export class ProviderRejected extends Error {
  readonly provider: Provider;
  readonly code: string;

  constructor(provider: Provider, code: string) {
    super(`${provider}: rejected (${code})`);
    this.name = 'ProviderRejected';
    this.provider = provider;
    this.code = code;
  }
}

/** The code of a 2xx answer whose body is not JSON (readJson). */
export const NOT_JSON = 'not_json';

/**
 * True when the provider took the request and its answer cannot be read. Unlike any other refusal
 * the work may have been done, so whoever sent it tries again and never reports it as refused.
 */
export const isUnreadable = (err: unknown): boolean =>
  err instanceof ProviderRejected && err.code === NOT_JSON;

/** 5xx, a timeout or a broken connection: worth a retry later. */
export class ProviderUnavailable extends Error {
  readonly provider: Provider;
  readonly status: number | undefined;

  constructor(provider: Provider, status?: number) {
    super(`${provider}: unavailable${status === undefined ? '' : ` (HTTP ${String(status)})`}`);
    this.name = 'ProviderUnavailable';
    this.provider = provider;
    this.status = status;
  }
}

/** True for a failure of the provider call itself, as opposed to our own (db-main, a bug). */
export function isProviderError(err: unknown): boolean {
  return (
    err instanceof AuthFailed ||
    err instanceof RateLimited ||
    err instanceof ProviderRejected ||
    err instanceof ProviderUnavailable ||
    err instanceof ProviderParserError ||
    err instanceof EgressRefused
  );
}

/** A stable error code for a provider failure, for health rows and job records. */
export function providerErrorCode(err: unknown): string {
  if (err instanceof AuthFailed) return 'provider.auth_failed';
  if (err instanceof RateLimited) return 'provider.rate_limited';
  if (err instanceof ProviderRejected) return 'provider.rejected';
  if (err instanceof ProviderUnavailable) return 'provider.unavailable';
  if (err instanceof ProviderParserError) return 'provider.parser_failed';
  if (err instanceof EgressRefused) return 'provider.egress_refused';
  return 'provider.failed';
}

/**
 * A provider answer the versioned parser cannot read (INT-5). It names the provider, parser,
 * version and field path only, never a value, and carries no cause (the Zod issue holds input).
 */
export class ProviderParserError extends Error {
  readonly provider: Provider;
  readonly parser: string;
  readonly version: number;
  readonly path: string;

  constructor(provider: Provider, parser: string, version: number, path: string) {
    super(`Parser ${provider}.${parser} v${String(version)} failed at ${path}`);
    this.name = 'ProviderParserError';
    this.provider = provider;
    this.parser = parser;
    this.version = version;
    this.path = path;
  }

  toJSON() {
    return { provider: this.provider, parser: this.parser, version: this.version, path: this.path };
  }
}
