import {
  adsBudgetDay,
  londonDate,
  type AdsEdit,
  type AdsEditProblem,
  type TenantContext,
} from '@omnibridge/core';
import { sql } from 'kysely';
import { ADS_MODULE_ON, type AdsChangeRepository } from './ads-changes.ts';
import {
  insertRun,
  NO_ITEMS,
  readRules,
  type AdsRule,
  type AdsRunItemInput,
} from './ads-rule-shared.ts';
import type { Trx } from './finance-shared.ts';

/*
 * AD-3: the daily budgets that a day-of-week rule holds, and the usual ones they go back to. A row
 * follows its edit: what Amazon took counts, what it refused never happened, and what it never
 * answered is settled by the next read. A budget that somebody else changed is theirs from then on.
 */

export interface HeldBudget {
  campaignId: string;
  name: string;
  ruleId: string;
  /** Goes back to this. */
  usual: number;
  /** What our edits last made of it. */
  now: number;
  set: number;
  /** The edit whose answer is waited for. */
  changeId: string | null;
  leftAlone: boolean;
  /** The London day on which it was last put back. */
  restoredOn: string | null;
  /** The campaign's budget as OmniBridge holds it. */
  stored: number | null;
}

/** Of one profile, by campaign, each as far as its edit has come. The profile is locked. */
export async function readHeld(
  trx: Trx,
  ctx: TenantContext,
  profileId: string,
): Promise<Map<string, HeldBudget>> {
  const { rows } = await sql<{
    campaign_id: string;
    name: string;
    rule_id: string;
    usual: number;
    now: number;
    set: number;
    change_id: string | null;
    left_alone: boolean;
    restored_on: string | null;
    stored: number | null;
    done: boolean | null;
    problem: AdsEditProblem | null;
    read_since: boolean | null;
  }>`
    SELECT b.campaign_id, c.name, b.rule_id, b.usual_pence::integer AS usual,
           b.now_pence::integer AS now, b.set_pence::integer AS set, b.change_id, b.left_alone,
           b.restored_on::text AS restored_on, c.budget_pence::integer AS stored,
           h.done_at IS NOT NULL AS done, h.problem,
           p.structure_read_at > coalesce(h.sent_at, h.created_at) AS read_since
      FROM app.ads_rule_budgets b
      JOIN app.ads_campaigns c ON c.workspace_id = b.workspace_id AND c.profile_id = b.profile_id
       AND c.id = b.campaign_id
      JOIN app.ads_profiles p ON p.workspace_id = b.workspace_id AND p.id = b.profile_id
      LEFT JOIN app.ads_changes h ON h.workspace_id = b.workspace_id AND h.id = b.change_id
     WHERE b.workspace_id = ${ctx.workspaceId}::uuid AND b.profile_id = ${profileId}::uuid
     ORDER BY b.campaign_id`.execute(trx);
  return new Map(
    rows.map((r) => {
      const held: HeldBudget = {
        campaignId: r.campaign_id,
        name: r.name,
        ruleId: r.rule_id,
        usual: r.usual,
        now: r.now,
        set: r.set,
        changeId: r.change_id,
        leftAlone: r.left_alone,
        restoredOn: r.restored_on,
        stored: r.stored,
      };
      if (held.changeId !== null) {
        const unsure = r.problem === 'not_confirmed';
        if (r.done === true || (unsure && r.stored === r.set)) {
          held.now = r.set;
          held.changeId = null;
        } else if (r.problem !== null && (!unsure || r.read_since === true)) {
          held.set = r.now;
          held.changeId = null;
        }
      }
      if (held.changeId === null && held.stored !== held.now) held.leftAlone = true;
      return [held.campaignId, held];
    }),
  );
}

/** Keeps what became of the rows; one with nothing left to put back goes. */
export async function storeHeld(
  trx: Trx,
  ctx: TenantContext,
  profile: { id: string; companyId: string },
  held: readonly HeldBudget[],
): Promise<void> {
  const rows = held.map((h) => ({
    workspace_id: ctx.workspaceId,
    campaign_id: h.campaignId,
    company_id: profile.companyId,
    profile_id: profile.id,
    rule_id: h.ruleId,
    usual_pence: h.usual,
    now_pence: h.now,
    set_pence: h.set,
    change_id: h.changeId,
    left_alone: h.leftAlone,
    restored_on: h.restoredOn,
  }));
  await sql`
    DELETE FROM app.ads_rule_budgets
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profile.id}::uuid`.execute(
    trx,
  );
  await sql`
    INSERT INTO app.ads_rule_budgets
    SELECT x.* FROM jsonb_populate_recordset(NULL::app.ads_rule_budgets,
                                             ${JSON.stringify(rows)}::jsonb) x`.execute(trx);
}

/** A schedule that is on, has its day, and looks at this campaign. */
export const schedules = (rule: AdsRule, campaignId: string, today: string): boolean =>
  rule.on &&
  rule.schedule.kind === 'budget_days' &&
  adsBudgetDay(rule.schedule, today) &&
  (rule.campaignIds === null || rule.campaignIds.includes(campaignId));

export const budgetEdit = (id: string, from: number, to: number): AdsEdit => ({
  kind: 'campaign_budget',
  id,
  from: { pence: from, word: null },
  to: { pence: to, word: null },
  text: null,
});

/**
 * Puts back the usual budget of every campaign that no schedule holds today: its day is over, its
 * rule is off, changed or deleted, or the workspace has lost the module. Never held up by a rule's own limits. One that Amazon does not
 * take is tried again the next day. Answers with the runs it wrote. The profile is locked.
 */
export async function putBudgetsBack(
  trx: Trx,
  ctx: TenantContext,
  changes: Pick<AdsChangeRepository, 'preview' | 'send'>,
  profile: { id: string; companyId: string },
  {
    at,
    dueAt,
  }: { at: Date; /** The planned run of a rule that this is. */ dueAt?: Map<string, Date> },
): Promise<Map<string, string>> {
  const runs = new Map<string, string>();
  const held = await readHeld(trx, ctx, profile.id);
  if (held.size === 0) return runs;
  const today = londonDate(at);
  const ids = [...new Set([...held.values()].map((h) => h.ruleId))];
  const rules = await readRules(
    trx,
    ctx,
    sql`r.profile_id = ${profile.id}::uuid AND (r.is_on OR r.id = ANY (${ids}::uuid[]))`,
  );
  const { rows: module } = await sql<{ on: boolean }>`SELECT ${ADS_MODULE_ON(ctx)} AS on`.execute(
    trx,
  );
  const moduleOn = module[0]?.on === true;
  const back: HeldBudget[] = [];
  for (const h of [...held.values()]) {
    // Another schedule that begins today can take it over in its own run, until it has had that.
    const wanted =
      moduleOn &&
      rules.some(
        (r) =>
          schedules(r, h.campaignId, today) &&
          (r.id === h.ruleId || (!h.leftAlone && r.nextRunAt !== null && r.nextRunAt <= at)),
      );
    if (wanted || h.changeId !== null) continue;
    if (h.leftAlone || h.now === h.usual) held.delete(h.campaignId);
    else if (h.restoredOn !== today) back.push(h);
  }
  if (back.length > 0) {
    const edits = back.map((h) => budgetEdit(h.campaignId, h.now, h.usual));
    const { items } = await changes.preview(ctx, edits);
    const able = back.filter((h, i) => {
      if (items[i]?.problem === 'not_found') held.delete(h.campaignId);
      return items[i]?.problem === null;
    });
    for (const [ruleId, mine] of Map.groupBy(able, (h) => h.ruleId)) {
      const rule = rules.find((r) => r.id === ruleId);
      if (rule === undefined) throw new Error('A held budget has its rule');
      const { ids: changeIds } = await changes.send(
        ctx,
        { ruleId, version: rule.version, why: 'restore' },
        mine.map((h) => budgetEdit(h.campaignId, h.now, h.usual)),
        { confirmed: true },
      );
      const log = mine.map((h, i): AdsRunItemInput => {
        h.set = h.usual;
        h.changeId = changeIds[i] ?? null;
        h.restoredOn = today;
        return {
          label: h.name,
          campaignId: h.campaignId,
          action: 'budget',
          old: h.now,
          new: h.usual,
          sums: null,
          capped: false,
          skipped: null,
          changeId: h.changeId,
        };
      });
      const runId = await insertRun(trx, ctx, rule, {
        ...NO_ITEMS,
        state: 'done',
        stopped: null,
        itemsChecked: mine.length,
        itemsMatched: mine.length,
        changes: mine.length,
        items: log,
        dry: false,
        dueAt: dueAt?.get(ruleId) ?? null,
        at,
      });
      runs.set(ruleId, runId);
    }
  }
  await storeHeld(trx, ctx, profile, [...held.values()]);
  return runs;
}
