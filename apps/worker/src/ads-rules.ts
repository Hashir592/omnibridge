/**
 * T-1903 (AD-3, NTF-1, ADR-116 15): the jobs of the advertising rules. `AdsRuleEngine` decides and
 * writes; here the runs are queued and the admins are told. A run, its edits, its log and its notice
 * are one transaction of the job, so a job that starts again finds the rule no longer due.
 */
import type { Notifier, TenantContext, TenantRunner } from '@omnibridge/core';
import type { AdsRuleEngine, AdsRuleNotice, AdsRuleOutcome } from '@omnibridge/db';
import {
  adsRuleCareJob,
  adsRuleRunJob,
  type AdsRuleDryPayload,
  type AdsRulePayload,
  type JobHandler,
  type JobQueue,
  type PhasedHandler,
} from '@omnibridge/queue';

type Notices = Pick<Notifier, 'raise' | 'resolve'>;

const nothing = () => Promise.resolve(undefined);
const ruleOf = (n: AdsRuleNotice) => ({ kind: 'ads_rule', id: n.ruleId });
const runOf = (n: AdsRuleNotice) => ({ kind: 'ads_rule_run', id: n.runId });
const placeOf = ({ companyId, channelAccountId }: AdsRuleNotice) => ({
  companyId,
  channelAccountId,
});

/** Resolved and raised again, so each day it did not run is new (NTF-5). */
async function tellStopped(notifier: Notices, ctx: TenantContext, o: AdsRuleOutcome) {
  await notifier.resolve(ctx, 'ads.rule_stopped', ruleOf(o));
  await notifier.raise(ctx, {
    type: 'ads.rule_stopped',
    record: ruleOf(o),
    ...placeOf(o),
    params: { run_id: o.runId },
  });
}

/** ads.rule_run: a rule whose time has come. */
export function adsRuleRunHandler(deps: {
  rules: Pick<AdsRuleEngine, 'run' | 'failed'>;
  notifier: Notices;
}): PhasedHandler<AdsRulePayload, undefined> {
  return {
    prepare: nothing,
    commit: async ({ ctx, payload }) => {
      const ran = await deps.rules.run(ctx, payload.rule_id);
      if (ran === null) return { skipped: 'not_due' };
      if (ran.stopped === null) await deps.notifier.resolve(ctx, 'ads.rule_stopped', ruleOf(ran));
      else await tellStopped(deps.notifier, ctx, ran);
      if (ran.changes > 0) {
        await deps.notifier.raise(ctx, {
          type: 'ads.rule_changes',
          record: runOf(ran),
          ...placeOf(ran),
          params: { rule_id: ran.ruleId, changes: ran.changes },
        });
      }
      return { run_id: ran.runId, changes: ran.changes, stopped: ran.stopped };
    },
    failed: async ({ ctx, payload }) => {
      const ran = await deps.rules.failed(ctx, payload.rule_id);
      if (ran !== null) await tellStopped(deps.notifier, ctx, ran);
    },
  };
}

/** ads.rule_dry: works out what a rule would change, and changes nothing. */
export function adsRuleDryHandler(deps: {
  rules: Pick<AdsRuleEngine, 'tryOut' | 'tryOutFailed'>;
}): PhasedHandler<AdsRuleDryPayload, undefined> {
  return {
    prepare: nothing,
    commit: ({ ctx, payload }) => deps.rules.tryOut(ctx, payload.run_id),
    failed: ({ ctx, payload }) => deps.rules.tryOutFailed(ctx, payload.run_id),
  };
}

/** ads.rule_care: usual budgets still to be put back, and the edits that Amazon refused. */
export function adsRuleCareHandler(deps: {
  rules: Pick<AdsRuleEngine, 'care'>;
  notifier: Pick<Notifier, 'raise'>;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => {
    const refused = await deps.rules.care(ctx);
    for (const n of refused) {
      await deps.notifier.raise(ctx, {
        type: 'ads.rule_stopped',
        record: runOf(n),
        ...placeOf(n),
        params: { rule_id: n.ruleId },
      });
    }
    return { refused: refused.length };
  };
}

/**
 * Every five minutes: one ads.rule_run job for each rule that is due, in the order they run in. The
 * keys hold the hour, so one that could not even be noted as failed is tried again.
 */
export async function sweepAdsRules({
  directory,
  tenancy,
  rules,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  rules: Pick<AdsRuleEngine, 'any' | 'due'>;
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const hour = now.toISOString().slice(0, 13);
  let sent = 0;
  for (const workspaceId of await directory.listIds()) {
    const due = await tenancy.runWorkspace({ workspaceId }, async (ctx) =>
      (await rules.any(ctx)) ? rules.due(ctx) : undefined,
    );
    if (due === undefined) continue;
    const ctx = { workspaceId, companyIds: [] };
    await queue.send(adsRuleCareJob, {
      ctx,
      idempotencyKey: `ads.rule_care:${hour}`,
      payload: {},
    });
    for (const { ruleId, channelAccountId, dueAt } of due) {
      await queue.send(adsRuleRunJob, {
        ctx,
        channelAccountId,
        idempotencyKey: `ads.rule_run:${ruleId}:${String(dueAt.getTime())}:${hour}`,
        payload: { rule_id: ruleId },
      });
      sent += 1;
    }
  }
  return sent;
}
