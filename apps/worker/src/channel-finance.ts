/**
 * T-1701 in the worker (FEE-1, FEE-4, ADR-112 2 and 3): each Amazon and eBay account's money rows
 * and payouts, every 6 hours, read-only. Rows are read by date up to now, then each closed payout's
 * rows whole, so what a channel books late still joins its payout. Everything stored is kept once
 * however often it is read. eBay's calls are signed: until a platform admin has had the signing key
 * made, eBay's money is not read (ADR-108 5).
 */
import {
  EBAY_SIGNING_KEY_REMINDER_DAYS,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import type { Secret } from '@omnibridge/crypto';
import type { ChannelFinanceRepository, FinanceAccount } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { AMAZON_APIS, type AmazonAdapter } from '@omnibridge/provider-amazon';
import {
  EBAY_APIS,
  EBAY_FINANCE_MAX,
  EbaySigningKey,
  type EbayFinancesApi,
  type EbaySigningKeyApi,
} from '@omnibridge/provider-ebay';
import {
  AuthFailed,
  GovernorHeld,
  ProviderRejected,
  type AccessToken,
  type CallSession,
  type ChannelAdapter,
  type FinancePage,
  type FinancePayout,
  type FinanceTransaction,
  type SetAside,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import type { PhasedHandler } from '@omnibridge/queue';
import { callFailed, openAmazonSession } from './amazon.ts';
import { openEbaySession } from './ebay-session.ts';

const DAY_MS = 86_400_000;
/** The first read goes this far back, as the orders do. */
const BACKFILL_MS = 90 * DAY_MS;
/** One question asks for this much time. */
const WINDOW_MS = 7 * DAY_MS;
/** Read again each time: Amazon says a row may appear up to 48 hours after its date. */
const OVERLAP_MS = 3 * DAY_MS;
/** Amazon refuses an end closer to now than 2 minutes. */
const SETTLE_MS = 5 * 60_000;
/** The payouts asked for again each time; one that has not ended is asked for however old. */
const PAYOUT_BACK_MS = 35 * DAY_MS;
/** One question for payouts asks for this much time. */
const PAYOUT_WINDOW_MS = 30 * DAY_MS;
/** A payout that does not add up is read again at the next run, not twice in the same one. */
const REREAD_MS = 5 * 3_600_000;

/** A hold this short is waited out in the run; a longer one ends it, to go on later. */
const HOLD_MS = 30_000;
/** All those waits of one run together, well inside the job's half hour. */
const HOLDS_MS = 15 * 60_000;

type Which = { from: Date; to: Date } | { payoutRef: string };

/** One channel's two questions, with its session and key inside. */
interface Reader {
  /** More rows than this for one question: it is asked in two halves (eBay pages by position). */
  max: number;
  transactions(which: Which, page?: string): Promise<FinancePage<FinanceTransaction>>;
  payouts(which: { from: Date; to: Date }, page?: string): Promise<FinancePage<FinancePayout>>;
}

export type FinanceReadResult =
  { skipped: 'disconnected' | 'no_signing_key' } | { read: number; added: number };

export interface FinanceReadDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  amazon: () => Promise<
    Pick<AmazonAdapter, 'authenticate' | 'financeTransactions' | 'financePayouts'>
  >;
  ebay: () => Promise<Pick<ChannelAdapter, 'authenticate'> & EbayFinancesApi>;
  /** The sealed eBay signing key in use, or undefined while there is none. */
  signingKey: () => Promise<Secret | undefined>;
  finance: Pick<
    ChannelFinanceRepository,
    | 'position'
    | 'readUpTo'
    | 'ran'
    | 'storeEntries'
    | 'storePayouts'
    | 'payoutsToRead'
    | 'payoutRead'
    | 'oldestOpenPayout'
  >;
  notifier: Pick<Notifier, 'raise' | 'raisePlatform'>;
  logger: Logger;
  sleep?: (ms: number) => Promise<void>;
}

/** finance.read: one account's money rows and payouts. */
export function financeReadHandler(
  deps: FinanceReadDeps,
): PhasedHandler<Record<string, never>, FinanceReadResult> {
  const { ports, finance } = deps;
  const now = ports.now ?? (() => new Date());

  /**
   * Amazon's bucket gives one call every 2 seconds once its burst is used. A run that ended there
   * would ask for the same week or payout from its first page again, and one longer than the burst
   * would never be read to its end: so a short hold is waited out here.
   */
  function patient(): <T>(ask: () => Promise<T>) => Promise<T> {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let waited = 0;
    return async (ask) => {
      for (;;) {
        try {
          return await ask();
        } catch (err) {
          if (!(err instanceof GovernorHeld)) throw err;
          const ms = Math.max(err.retryAfterMs ?? Number.POSITIVE_INFINITY, 100);
          if (ms > HOLD_MS || waited + ms > HOLDS_MS) throw err;
          waited += ms;
          await sleep(ms);
        }
      }
    };
  }

  /** The account's channel, whichever it is; undefined when it is not in use. */
  async function open(
    job: Parameters<PhasedHandler<Record<string, never>, FinanceReadResult>['prepare']>[0],
  ): Promise<
    | { reader: Reader; session: CallSession; account: FinanceAccount }
    | 'disconnected'
    | 'no_signing_key'
  > {
    const workspaceId = job.envelope.workspace_id;
    const id = job.envelope.channel_account_id;
    const provider =
      id === undefined
        ? undefined
        : await ports.tenancy.runWorkspace(
            { workspaceId },
            async (ctx) => (await ports.accounts.get(ctx, id, now()))?.provider,
          );
    if (provider === 'amazon') {
      const opened = await openAmazonSession({ ports, adapter: deps.amazon }, job);
      if (opened === undefined) return 'disconnected';
      const { adapter, session, account } = opened;
      const wait = patient();
      return {
        session,
        account: { ...account, provider },
        reader: {
          max: Number.POSITIVE_INFINITY,
          transactions: (which, page) =>
            wait(() =>
              session.call(AMAZON_APIS.transactions, (a) =>
                adapter.financeTransactions(a, which, page),
              ),
            ),
          payouts: (which, page) =>
            wait(() =>
              session.call(AMAZON_APIS.payouts, (a) => adapter.financePayouts(a, which, page)),
            ),
        },
      };
    }
    if (provider !== 'ebay') return 'disconnected';
    const opened = await openEbaySession({ ports, adapter: deps.ebay }, job);
    if (opened === undefined) return 'disconnected';
    const { adapter, session, account } = opened;
    let key: EbaySigningKey;
    try {
      const secret = await deps.signingKey();
      if (secret === undefined) return 'no_signing_key';
      key = EbaySigningKey.open(secret);
    } catch (err) {
      // It is there and cannot be opened: the Finance tab says the reading fails, and so does the
      // job. The cause is ours alone, so nothing counts against the account.
      await ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
        await finance.position(ctx, { ...account, provider }, now(), BACKFILL_MS);
        await finance.ran(ctx, account.channelAccountId, false, now());
      });
      throw err;
    }
    // eBay refuses every call signed with a key it has ended: that is no account's fault.
    if (key.expiresAt <= now()) return 'no_signing_key';
    /**
     * The session asks again with a new token after a 401. One that eBay then refuses too says
     * nothing about the seller's consent, whatever its words: this call was refused (INT-4). A
     * token eBay will not give is still a sign-in failure: that error does not come from here.
     */
    const call = async <T>(fn: (a: AccessToken) => Promise<T>): Promise<T> => {
      let refused: unknown;
      try {
        return await session.call(EBAY_APIS.finances, async (a) => {
          try {
            return await fn(a);
          } catch (err) {
            refused = err;
            throw err;
          }
        });
      } catch (err) {
        if (err === refused && err instanceof AuthFailed && !err.revoked)
          throw new ProviderRejected('ebay', 'signed_call_refused');
        throw err;
      }
    };
    return {
      session,
      account: { ...account, provider },
      reader: {
        max: EBAY_FINANCE_MAX,
        transactions: (which, page) =>
          call((a) => adapter.financeTransactions(a, key, which, page)),
        payouts: (which, page) => call((a) => adapter.financePayouts(a, key, which, page)),
      },
    };
  }

  async function read(
    workspaceId: string,
    account: FinanceAccount,
    reader: Reader,
    asides: Map<string, SetAside>,
  ): Promise<{ read: number; added: number }> {
    const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
      ports.tenancy.runWorkspace({ workspaceId }, fn);
    const id = account.channelAccountId;
    const startedAt = now();
    let seen = 0;
    let added = 0;
    const setAside = (page: FinancePage<unknown>) => {
      for (const s of page.setAside) asides.set(s.externalId ?? `?${String(asides.size)}`, s);
    };
    const store = async (page: FinancePage<FinanceTransaction>) => {
      setAside(page);
      seen += page.items.reduce((n, t) => n + t.parts.length, 0);
      const stored = await inW((ctx) => finance.storeEntries(ctx, account, page.items, now()));
      added += stored.added;
    };
    /** Every page of one question; false when it has too many rows to page through. */
    const readAll = async (which: Which, canSplit: boolean): Promise<boolean> => {
      let page: string | undefined;
      do {
        const res = await reader.transactions(which, page);
        if (canSplit && page === undefined && (res.total ?? 0) > reader.max) return false;
        await store(res);
        page = res.next;
      } while (page !== undefined);
      return true;
    };

    const position = await inW((ctx) => finance.position(ctx, account, startedAt, BACKFILL_MS));
    const until = startedAt.getTime() - SETTLE_MS;
    const first = position.lastReadAt === null;
    let from = Math.max(
      position.historyFrom.getTime(),
      position.readTo.getTime() - (first ? 0 : OVERLAP_MS),
    );
    let size = WINDOW_MS;
    while (from < until) {
      const to = Math.min(from + size, until);
      // Half an hour with more rows than eBay pages through is read as far as it goes.
      if (!(await readAll({ from: new Date(from), to: new Date(to) }, size > 1_800_000))) {
        size = Math.floor(size / 2);
        continue;
      }
      await inW((ctx) => finance.readUpTo(ctx, id, new Date(to)));
      from = to;
    }

    const oldestOpen = await inW((ctx) => finance.oldestOpenPayout(ctx, id));
    let payoutsFrom = position.historyFrom.getTime();
    if (position.lastReadAt !== null) {
      const recent = position.lastReadAt.getTime() - PAYOUT_BACK_MS;
      const open = oldestOpen === null ? recent : Date.parse(oldestOpen) - DAY_MS;
      payoutsFrom = Math.max(payoutsFrom, Math.min(recent, open));
    }
    for (let at = payoutsFrom; at < until; at += PAYOUT_WINDOW_MS) {
      const which = { from: new Date(at), to: new Date(Math.min(at + PAYOUT_WINDOW_MS, until)) };
      let page: string | undefined;
      do {
        const res = await reader.payouts(which, page);
        setAside(res);
        await inW((ctx) => finance.storePayouts(ctx, account, res.items, now()));
        page = res.next;
      } while (page !== undefined);
    }
    const reread = new Date(startedAt.getTime() - REREAD_MS);
    for (const payoutRef of await inW((ctx) => finance.payoutsToRead(ctx, id, startedAt, reread))) {
      await readAll({ payoutRef }, false);
      await inW((ctx) => finance.payoutRead(ctx, id, payoutRef, now()));
    }
    return { read: seen, added };
  }

  /** INT-5: what could not be stored is counted in one notice per account, never dropped quietly. */
  async function noticeSetAside(
    ctx: TenantContext,
    account: FinanceAccount,
    asides: ReadonlyMap<string, SetAside>,
  ): Promise<void> {
    if (asides.size === 0) return;
    const count = (reason: SetAside['reason']) =>
      [...asides.values()].filter((s) => s.reason === reason).length;
    const id = account.channelAccountId;
    await deps.notifier.raise(ctx, {
      type: 'finance.set_aside',
      record: { kind: 'channel_account', id },
      companyId: account.companyId,
      channelAccountId: id,
      params: {
        count: asides.size,
        notGbp: count('not_gbp'),
        idTooLong: count('id_too_long'),
        unreadable: count('unreadable'),
      },
    });
    if (count('unreadable') > 0) {
      await deps.notifier.raisePlatform(ctx, {
        type: 'platform.report_failure',
        record: { kind: 'finance_unreadable', id },
      });
    }
  }

  return {
    prepare: async (job) => {
      const opened = await open(job);
      if (typeof opened === 'string') return { skipped: opened };
      const { reader, session, account } = opened;
      const workspaceId = job.envelope.workspace_id;
      const id = account.channelAccountId;
      const startedAt = now();
      const asides = new Map<string, SetAside>();
      let result: FinanceReadResult;
      try {
        result = await read(workspaceId, account, reader, asides);
      } catch (err) {
        await ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
          await noticeSetAside(ctx, account, asides);
          // Waiting for the rate limit is not a failure: the job goes on from where it is.
          if (!(err instanceof GovernorHeld)) await finance.ran(ctx, id, false, startedAt);
        });
        return callFailed(deps, session, err, { workspaceId, channelAccountId: id });
      }
      await ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
        await session.succeeded(ctx);
        await finance.ran(ctx, id, true, startedAt);
        await noticeSetAside(ctx, account, asides);
      });
      return result;
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/**
 * ADR-108 (5): the eBay signing key a platform admin asked for. eBay gives the private key once, so
 * it is sealed at once and never logged or shown. A failure is kept as a code for the console.
 */
export async function makeEbaySigningKey(deps: {
  keys: {
    claim(now: Date): Promise<string | undefined>;
    made(id: string, key: { secret: Secret; expiresAt: Date }, now: Date): Promise<boolean>;
    failed(id: string, code: string, now: Date): Promise<void>;
  };
  ebay: () => Promise<{ appToken(): Promise<AccessToken> } & EbaySigningKeyApi>;
  /** Counts one call in eBay's daily budget before it is sent (invariant 16). */
  reserve: (api: string) => Promise<boolean>;
  logger: Logger;
  now?: () => Date;
}): Promise<'none' | 'made' | 'failed'> {
  const now = deps.now ?? (() => new Date());
  // Claimed before eBay is asked, so two workers never have two keys made.
  const id = await deps.keys.claim(now());
  if (id === undefined) return 'none';
  try {
    const adapter = await deps.ebay();
    for (const api of [EBAY_APIS.appToken, EBAY_APIS.signingKey]) {
      if (await deps.reserve(api)) continue;
      await deps.keys.failed(id, 'daily_limit', now());
      return 'failed';
    }
    const key = await adapter.createSigningKey(await adapter.appToken());
    if (!(await deps.keys.made(id, key, now()))) {
      // Another run finished this request while this one was away: its key is the one in use.
      deps.logger.warn(
        { event: 'ebay.signing_key_unused' },
        'an eBay signing key was made and not kept: the request was done already',
      );
      return 'none';
    }
    deps.logger.info({ event: 'ebay.signing_key_made' }, 'eBay signing key made and sealed');
    return 'made';
  } catch (err) {
    const code =
      err instanceof AuthFailed
        ? 'app_keys_refused'
        : err instanceof ProviderRejected
          ? 'ebay_refused'
          : (err as { code?: unknown }).code === 'provider.not_configured'
            ? 'app_keys_missing'
            : 'no_answer';
    await deps.keys.failed(id, code, now());
    deps.logger.error({ event: 'ebay.signing_key_failed', code }, 'eBay signing key not made');
    return 'failed';
  }
}

/**
 * eBay ends its signing key after 3 years. Platform admins are reminded 30, 15 and 7 days before, as
 * for Amazon's secret (AMZ-10): each reminder is its own notice, and a promoted key resolves them.
 */
export async function watchEbaySigningKey(deps: {
  keys: { expiresAt(): Promise<Date | undefined> };
  notifier: Pick<Notifier, 'raisePlatform' | 'resolvePlatform'>;
  now: Date;
}): Promise<{ reminders: number }> {
  const end = await deps.keys.expiresAt();
  const left =
    end === undefined ? Number.POSITIVE_INFINITY : (end.getTime() - deps.now.getTime()) / DAY_MS;
  let reminders = 0;
  for (const days of EBAY_SIGNING_KEY_REMINDER_DAYS) {
    const record = { kind: 'ebay_signing_key', id: String(days) };
    if (left <= days) {
      reminders += 1;
      await deps.notifier.raisePlatform(null, {
        type: 'platform.ebay_signing_key_ends',
        record,
        params: { days },
      });
    } else {
      await deps.notifier.resolvePlatform(null, 'platform.ebay_signing_key_ends', record);
    }
  }
  return { reminders };
}
