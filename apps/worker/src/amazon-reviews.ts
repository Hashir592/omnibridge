/**
 * T-1802 (CS-5): an Amazon account's review requests, one job a day while an admin has them on. For
 * each candidate order Amazon is asked whether it allows a request, and when it does, one is sent.
 * At most one per order, ever: the order is marked as asked in its own transaction before the
 * request goes out, so a lost answer or a crash is never followed by a second one. Only an answer
 * that says nothing was sent takes the mark off. Order IDs only, never a buyer.
 */
import { londonDate, type TenantContext } from '@omnibridge/core';
import type { AmazonReviewRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { AMAZON_APIS, type AmazonAdapter } from '@omnibridge/provider-amazon';
import {
  GovernorHeld,
  isProviderError,
  isUnreadable,
  ProviderRejected,
  ProviderUnavailable,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { GovernorWait, type PhasedHandler } from '@omnibridge/queue';
import { callFailed, openAmazonSession } from './amazon.ts';

/** Orders looked at in one run; the job then comes back for the rest. */
const ORDERS_PER_RUN = 200;
/** Refused calls in a row that end the day: the app may lack the Buyer Solicitation role. */
const REFUSED_IN_A_ROW = 5;
/** Amazon allows 1 call a second and 5 at once: after a hold, wait for all 5. */
const REFILL_MS = 5_000;

export type AmazonReviewResult =
  | { skipped: 'disconnected' }
  | { held: 'maintenance' | 'kill_switch' | 'closed' }
  | { sent: number; notEligible: number; refused: number };

export interface AmazonReviewDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate' | 'mayAskForReview' | 'askForReview'>>;
  reviews: Pick<AmazonReviewRepository, 'next' | 'looked' | 'claim' | 'refused' | 'sent'>;
  /** The maintenance and kill switches, read just before each request (SAFE-2, SAFE-3). */
  gate(
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<{ maintenance: boolean; paused: boolean; closed: boolean }>;
  logger: Logger;
}

/** The request may have gone out: its answer was lost or cannot be read, or the failure is ours. */
const mayBeSent = (err: unknown) =>
  err instanceof ProviderUnavailable || isUnreadable(err) || !isProviderError(err);

export function amazonReviewHandler(
  deps: AmazonReviewDeps,
): PhasedHandler<Record<string, never>, AmazonReviewResult> {
  const now = deps.ports.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const opened = await openAmazonSession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const { channelAccountId: id } = account;
      const workspaceId = job.envelope.workspace_id;
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.ports.tenancy.runWorkspace({ workspaceId }, fn);
      const held = async (
        ctx: TenantContext,
      ): Promise<'closed' | 'maintenance' | 'kill_switch' | undefined> => {
        const { maintenance, paused, closed } = await deps.gate(ctx, id);
        return closed ? 'closed' : maintenance ? 'maintenance' : paused ? 'kill_switch' : undefined;
      };

      const done = { sent: 0, notEligible: 0, refused: 0 };
      let refusedInARow = 0;

      /** One order: false when its request was held back by a switch or a change to the order. */
      const ask = async (orderId: string, orderRef: string) => {
        let claimed = false as boolean;
        try {
          const sent = await session.call(AMAZON_APIS.askForReview, async (access) => {
            // After the governor's admission and just before the request, on every try: one that
            // follows a 429 keeps its claim and reads the switches again.
            const go = await inWorkspace(async (ctx) => {
              if ((await held(ctx)) !== undefined) return false;
              return (
                claimed || (await deps.reviews.claim(ctx, id, orderId, londonDate(now()), now()))
              );
            });
            if (!go) return false;
            claimed = true;
            await adapter.askForReview(access, orderRef);
            return true;
          });
          await inWorkspace(async (ctx) => {
            if (sent) await deps.reviews.sent(ctx, orderId, now());
            // The try before was refused, and this one was held back.
            else if (claimed) await deps.reviews.refused(ctx, orderId, now());
          });
          return sent;
        } catch (err) {
          if (claimed && !mayBeSent(err)) {
            await inWorkspace((ctx) => deps.reviews.refused(ctx, orderId, now()));
          }
          throw err;
        }
      };

      try {
        for (let n = 0; refusedInARow < REFUSED_IN_A_ROW; n += 1) {
          const step = await inWorkspace(async (ctx) => {
            const reason = await held(ctx);
            return reason === undefined
              ? { order: await deps.reviews.next(ctx, id, londonDate(now())) }
              : { reason };
          });
          if (step.reason !== undefined) {
            await inWorkspace((ctx) => session.recordCalls(ctx));
            return { held: step.reason };
          }
          const { order } = step;
          if (order === undefined) break;
          if (n === ORDERS_PER_RUN) {
            await inWorkspace((ctx) => session.succeeded(ctx));
            throw new GovernorWait(now());
          }
          const { orderId, orderRef } = order;
          try {
            const allowed = await session.call(AMAZON_APIS.reviewActions, (access) =>
              adapter.mayAskForReview(access, orderRef),
            );
            if (!allowed) {
              await inWorkspace((ctx) =>
                deps.reviews.looked(ctx, id, orderId, 'not_eligible', now()),
              );
              done.notEligible += 1;
            } else if (await ask(orderId, orderRef)) {
              done.sent += 1;
            }
            refusedInARow = 0;
          } catch (err) {
            // Refused for this order: an error, looked at again tomorrow, and the others go on.
            if (!(err instanceof ProviderRejected)) throw err;
            await inWorkspace((ctx) => deps.reviews.looked(ctx, id, orderId, 'error', now()));
            done.refused += 1;
            refusedInARow += 1;
          }
        }
        await inWorkspace((ctx) => session.succeeded(ctx));
        if (done.refused > 0) {
          deps.logger.warn(
            { event: 'amazon.review_requests_refused', workspaceId, channelAccountId: id, ...done },
            'Amazon refused review requests',
          );
        }
        return done;
      } catch (err) {
        if (err instanceof GovernorWait) throw err;
        const later = new Date(now().getTime() + REFILL_MS);
        const cause =
          err instanceof GovernorHeld && err.until < later
            ? new GovernorHeld('amazon', later, { retryAfterMs: REFILL_MS, daily: false })
            : err;
        return callFailed(deps, session, cause, { workspaceId, channelAccountId: id });
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
