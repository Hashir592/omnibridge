/**
 * T-1502 in the worker: an eBay account's seller feedback (CS-3) every 2 hours and its seller
 * standards (HLT-2, HLT-4) once a day, as EBAY-6 allows. The buyer's username goes to pii-vault for
 * 30 days and nowhere else (DP-5). A reply is sent through the one outbound path (invariant 20).
 */
import { randomUUID } from 'node:crypto';
import {
  cleanPublicText,
  EBAY_STANDARD_METRICS,
  ebayLevelChange,
  londonDate,
  type EbaySellerLevel,
  type Notifier,
  type TenantContext,
  type TenantRunner,
} from '@omnibridge/core';
import {
  EBAY_FEEDBACK_NAME_DAYS,
  type EbayAccountRef,
  type EbayFeedbackInput,
  type EbayFeedbackRepository,
  type EbayStandardsReading,
  type EbayStandardsRepository,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  EBAY_APIS,
  EBAY_STANDARDS_PARSER,
  type EbayFeedback,
  type EbayFeedbackApi,
  type EbayStandardsApi,
} from '@omnibridge/provider-ebay';
import {
  ProviderParserError,
  ProviderRejected,
  type CallSession,
  type ChannelAdapter,
  type OutboundOperation,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import type { PhasedHandler } from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';
import { z } from 'zod';
import { callFailed } from './amazon.ts';
import { linkBuyerOrders, openEbaySession, sameWords } from './ebay-session.ts';

const DAY_MS = 86_400_000;
/** CS-3: what the list shows and the counts reach back to. */
const KEEP_DAYS = 365;
/** All 12 months are read this often: it brings changed ratings and what eBay removed. */
const FULL_READ_MS = 23 * 3_600_000;
/** Feedback older than this is history when it is first read, not news (as Amazon's). */
const NEWS_DAYS = 14;

export type EbayFeedbackAdapter = Pick<ChannelAdapter, 'authenticate'> & EbayFeedbackApi;
export type EbayStandardsAdapter = Pick<ChannelAdapter, 'authenticate'> & EbayStandardsApi;

export type EbayFeedbackResult = { skipped: 'disconnected' } | { read: number; added: number };

export interface EbayFeedbackDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<EbayFeedbackAdapter>;
  feedback: EbayFeedbackRepository;
  vault: Pick<VaultClient, 'ingest' | 'sameBuyer'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  logger: Logger;
}

const NEGATIVE = 'cs.negative_feedback';
/** Whether a page is listed from the newest to the oldest; one that cannot tell is not. */
function newestFirst(items: readonly EbayFeedback[]): boolean {
  const at = items.map((f) => f.leftAt.getTime());
  return (at[0] ?? 0) > (at.at(-1) ?? 0) && at.every((t, i) => i === 0 || t <= (at[i - 1] ?? t));
}

const feedbackRecord = (id: string) => ({ kind: 'ebay_feedback', id });

/** ebay.feedback (CS-3): what buyers left for one eBay account, and eBay's own counts. */
export function ebayFeedbackHandler(
  deps: EbayFeedbackDeps,
): PhasedHandler<Record<string, never>, EbayFeedbackResult> {
  const { ports, feedback } = deps;
  const now = ports.now ?? (() => new Date());

  /** The buyer's username, while it is kept; none when there is none or eBay deleted the buyer. */
  async function keepBuyer(
    workspaceId: string,
    account: EbayAccountRef,
    id: string,
    f: EbayFeedback,
  ): Promise<{ piiRef: string | null; textRemoved: boolean }> {
    const deleteAfter = new Date(f.leftAt.getTime() + EBAY_FEEDBACK_NAME_DAYS * DAY_MS);
    if (f.buyer === '' || deleteAfter <= now()) return { piiRef: null, textRemoved: false };
    try {
      const { pii_ref } = await deps.vault.ingest({
        workspace_id: workspaceId,
        kind: 'ebay_feedback',
        channel_account_id: account.channelAccountId,
        subject_type: 'feedback',
        subject_id: id,
        placed_at: f.leftAt.toISOString(),
        delete_after: deleteAfter.toISOString(),
        fields: { buyer_username: f.buyer },
      });
      return { piiRef: pii_ref, textRemoved: false };
    } catch (err) {
      // AT-10, ADR-108: eBay deleted this buyer, so the rating stays, without them or their words.
      if (err instanceof VaultError && err.code === 'buyer_deleted') {
        return { piiRef: null, textRemoved: f.comment !== null || f.reply !== null };
      }
      throw err;
    }
  }

  async function read(
    workspaceId: string,
    account: EbayAccountRef,
    session: CallSession,
    adapter: EbayFeedbackAdapter,
  ): Promise<{ read: number; added: number }> {
    const actor = { workspaceId };
    const id = account.channelAccountId;
    const startedAt = now();
    const daysAgo = (days: number) => new Date(startedAt.getTime() - days * DAY_MS);
    const oldest = daysAgo(KEEP_DAYS);
    const news = daysAgo(NEWS_DAYS);
    const before = await ports.tenancy.runWorkspace(actor, (ctx) => feedback.position(ctx, id));
    const full =
      before.fullAt === null || startedAt.getTime() - before.fullAt.getTime() >= FULL_READ_MS;
    let seen = 0;
    let added = 0;
    let unreadable = 0;
    for (let page = 1; ; page += 1) {
      const res = await session.call(EBAY_APIS.trading, (a) => adapter.feedback(a, page));
      unreadable += res.unreadable;
      const recent = [
        ...new Map(
          res.items.filter((f) => f.leftAt >= oldest).map((f) => [f.feedbackId, f]),
        ).values(),
      ];
      const known = await ports.tenancy.runWorkspace(actor, (ctx) =>
        feedback.known(
          ctx,
          id,
          recent.map((f) => f.feedbackId),
        ),
      );
      let changed = false;
      const rows: EbayFeedbackInput[] = [];
      for (const f of recent) {
        const here = known.get(f.feedbackId);
        const rowId = here?.id ?? randomUUID();
        // Ours is stored as it was typed until eBay has it. One that failed is cleaned here.
        const typed = here?.reply ?? null;
        const ours = typed === null ? null : cleanPublicText(typed, f.buyer);
        if (here === undefined) added += 1;
        // Words removed here stay on eBay: that is no change, or every read would be a full one.
        changed ||=
          here?.rating !== f.rating ||
          (!here.textRemoved &&
            (here.comment !== f.comment || (f.reply !== null && ours !== f.reply)));
        rows.push({
          id: rowId,
          externalId: f.feedbackId,
          rating: f.rating,
          comment: f.comment,
          leftAt: f.leftAt,
          itemId: f.itemId,
          itemTitle: f.itemTitle,
          reply: f.reply,
          ...(typed === null || ours === null || ours === typed
            ? {}
            : { heldReply: { typed, clean: ours } }),
          ...(here === undefined
            ? await keepBuyer(workspaceId, account, rowId, f)
            : { piiRef: null }),
        });
      }
      await ports.tenancy.runWorkspace(actor, async (ctx) => {
        const { rated } = await feedback.store(ctx, account, rows, now());
        for (const r of rated) {
          const record = feedbackRecord(r.id);
          if (r.rating !== 'neutral' && r.rating !== 'negative') {
            await deps.notifier.resolve(ctx, NEGATIVE, record);
          } else if (r.leftAt >= news) {
            await deps.notifier.raise(ctx, {
              type: NEGATIVE,
              record,
              ...account,
              params: { negative: r.rating === 'negative' },
            });
          }
        }
      });
      seen += recent.length;
      // Past 12 months, or past what is new, nothing more is asked. eBay does not promise an
      // order, so only a page that itself runs from the newest to the oldest says that.
      const past = res.items.length > 0 && recent.length === 0;
      const nothingNew = !full && !changed && res.unreadable === 0;
      if (page >= res.pages || (newestFirst(res.items) && (past || nothingNew))) break;
    }
    const counts = await session.call(EBAY_APIS.trading, (a) => adapter.feedbackCounts(a));
    await ports.tenancy.runWorkspace(actor, async (ctx) => {
      const { removed } = await feedback.finish(ctx, account, {
        at: startedAt,
        full,
        counts,
        oldest,
        // One that could not be read is still on eBay, so nothing is taken for removed.
        missingSince: full && unreadable === 0 ? before.fullAt : null,
      });
      for (const gone of removed) await deps.notifier.resolve(ctx, NEGATIVE, feedbackRecord(gone));
    });
    if (unreadable > 0) {
      deps.logger.error(
        {
          event: 'ebay.feedback_unreadable',
          workspaceId,
          channelAccountId: id,
          count: unreadable,
        },
        'eBay feedback left out: it could not be read',
      );
      await session.reportParser(new ProviderParserError('ebay', 'trading_feedback', 1, 'detail'));
    }
    return { read: seen, added };
  }

  return {
    prepare: async (job) => {
      const opened = await openEbaySession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const workspaceId = job.envelope.workspace_id;
      let result: EbayFeedbackResult;
      try {
        result = await read(workspaceId, account, session, adapter);
      } catch (err) {
        return callFailed(deps, session, err, {
          workspaceId,
          channelAccountId: account.channelAccountId,
        });
      }
      await ports.tenancy.runWorkspace({ workspaceId }, (ctx) => session.succeeded(ctx));
      await linkBuyerOrders({ ports, vault: deps.vault, store: feedback }, workspaceId, account);
      return result;
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

export type EbayStandardsResult =
  { skipped: 'disconnected' | 'read_today' } | { current: boolean; projected: boolean };

/** ebay.standards (HLT-2, HLT-4): one account's current and projected seller standards. */
export function ebayStandardsHandler(deps: {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<EbayStandardsAdapter>;
  standards: Pick<EbayStandardsRepository, 'store' | 'failed' | 'readAt'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, EbayStandardsResult> {
  const { ports } = deps;
  const now = ports.now ?? (() => new Date());

  /**
   * HLT-4: a worse level is a new notice, and a better one ends it. The seller level is the one
   * eBay decided; the rates are the projected ones, which move daily and can still be put right.
   */
  async function alerts(
    ctx: TenantContext,
    account: EbayAccountRef,
    before: Record<'current' | 'projected', EbayStandardsReading | null>,
    after: Record<'current' | 'projected', EbayStandardsReading | null>,
  ) {
    const check = async (
      type: string,
      kind: string,
      was: EbaySellerLevel | null,
      is: EbaySellerLevel | null,
    ) => {
      if (is === null || is === was) return;
      const record = { kind, id: account.channelAccountId };
      await deps.notifier.resolve(ctx, type, record);
      if (ebayLevelChange(was, is) === 'worse')
        await deps.notifier.raise(ctx, {
          type,
          record,
          ...account,
          params: { below_standard: is === 'below_standard' },
        });
    };
    await check(
      'health.status_changed',
      'channel_account',
      before.current?.level ?? null,
      after.current?.level ?? null,
    );
    for (const m of EBAY_STANDARD_METRICS) {
      await check(
        'health.band_changed',
        `ebay_${m}`,
        before.projected?.metrics[m].level ?? null,
        after.projected?.metrics[m].level ?? null,
      );
    }
  }

  return {
    prepare: async (job) => {
      const opened = await openEbaySession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const workspaceId = job.envelope.workspace_id;
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        ports.tenancy.runWorkspace({ workspaceId }, fn);
      // EBAY-6: once a day. A job the budget put off to the next day has read it by then, or this
      // one has: a second read would take the calls of an account that still waits.
      const readAt = await inWorkspace((ctx) =>
        deps.standards.readAt(ctx, account.channelAccountId),
      );
      if (readAt !== null && londonDate(readAt) === londonDate(now()))
        return { skipped: 'read_today' };
      try {
        const cycle = (which: 'CURRENT' | 'PROJECTED') =>
          session.call(EBAY_APIS.standards, (a) => adapter.sellerStandards(a, which));
        const read = { current: await cycle('CURRENT'), projected: await cycle('PROJECTED') };
        await inWorkspace(async (ctx) => {
          const at = now();
          const before = await deps.standards.store(ctx, account, read, {
            day: londonDate(at),
            now: at,
            parserVersion: EBAY_STANDARDS_PARSER.version,
          });
          await alerts(ctx, account, before, read);
          await session.succeeded(ctx);
        });
        return { current: read.current !== null, projected: read.projected !== null };
      } catch (err) {
        if (err instanceof ProviderParserError)
          await inWorkspace((ctx) => deps.standards.failed(ctx, account, now()));
        return callFailed(deps, session, err, {
          workspaceId,
          channelAccountId: account.channelAccountId,
        });
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/** CS-3: a reply by reference: its words are read from db-main when it is sent (7a). */
const Reply = z.object({ external_id: z.string().min(1).max(40) }).strict();

/**
 * CS-3: the public reply. Before every send eBay is asked how the feedback stands: a reply that is
 * there already is the answer to a lost one, or somebody else's, and is never sent over. It also
 * says who left it, so no buyer's name has to be kept for this.
 */
export function ebayFeedbackOperations(deps: {
  adapter: () => Promise<EbayFeedbackAdapter>;
  feedback: Pick<EbayFeedbackRepository, 'replyText' | 'keepReplyClean'>;
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
}): Readonly<Record<string, OutboundOperation<unknown>>> {
  return {
    'ebay.feedback_reply': {
      operation: 'ebay.feedback_reply',
      provider: 'ebay',
      api: EBAY_APIS.trading,
      authApi: EBAY_APIS.identity,
      governsCalls: true,
      payload: Reply,
      authenticate: async (credential) => (await deps.adapter()).authenticate(credential),
      send: async (token, p, write) => {
        const adapter = await deps.adapter();
        const text = await deps.tenancy.runWorkspace({ workspaceId: write.workspaceId }, (ctx) =>
          deps.feedback.replyText(ctx, write.id),
        );
        if (text === undefined) throw new ProviderRejected('ebay', 'ebay.reply_text_gone');
        const held = await write.call(EBAY_APIS.trading, () =>
          adapter.feedbackById(token, p.external_id),
        );
        if (held === undefined || held.buyer === '')
          throw new ProviderRejected('ebay', 'ebay.feedback_gone');
        // What was read is clean, so ours is compared clean too, and kept so once eBay has it.
        const clean = cleanPublicText(text, held.buyer);
        const replied = async () => {
          await deps.tenancy.runWorkspace({ workspaceId: write.workspaceId }, (ctx) =>
            deps.feedback.keepReplyClean(ctx, write.id, clean),
          );
          return { replied: true };
        };
        if (held.reply !== null) {
          if (sameWords(held.reply, clean)) return replied();
          throw new ProviderRejected('ebay', 'ebay.already_replied');
        }
        await write.call(EBAY_APIS.trading, () =>
          adapter.respondToFeedback(token, {
            feedbackId: p.external_id,
            buyer: held.buyer,
            text,
          }),
        );
        return replied();
      },
    } satisfies OutboundOperation<z.infer<typeof Reply>>,
  };
}
