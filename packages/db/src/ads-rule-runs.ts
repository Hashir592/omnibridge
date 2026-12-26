import {
  addDays,
  adsCoveredBy,
  adsKeywordKey,
  adsRuleMatches,
  adsRuleMove,
  adsRuleNextRun,
  adsRuleRange,
  adsRuleWinner,
  adsTermAllowed,
  londonDate,
  londonInstant,
  type AdsEdit,
  type AdsEditProblem,
  type AdsRuleMove,
  type AdsSums,
  type DayRange,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  ADS_CHANGE_ITEM,
  ADS_MODULE_ON,
  withdrawRuleEdits,
  type AdsChangeRepository,
  type AdsRuleWhy,
} from './ads-changes.ts';
import { readNegatives, readSettings, type AdsMatchType } from './ads-figures.ts';
import {
  budgetEdit,
  putBudgetsBack,
  readHeld,
  schedules,
  storeHeld,
  type HeldBudget,
} from './ads-rule-budgets.ts';
import {
  insertItems,
  insertRun,
  lockRuleProfile,
  NO_ITEMS,
  readRules,
  readRulesOn,
  readRuns,
  type AdsRule,
  type AdsRuleProfile,
  type AdsRuleRunItem,
  type AdsRuleSkip,
  type AdsRuleStop,
  type AdsRunItemInput,
  type AdsRunResult,
} from './ads-rule-shared.ts';
import type { Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * The runs of the advertising rules (T-1903: AD-3, ADR-116 15). A run is one transaction with its
 * edits, under the lock of its profile, so it happens once or not at all. It works from the figures
 * and values OmniBridge holds; the outbound path reads Amazon before each write (T-1902). A dry run
 * goes the same way up to the point where the edits would be sent.
 */

/** Figures and values may be two days old: yesterday's report can take a day to come. */
const OLD_DAYS = 2;
/** Items that were left alone, kept in the log of one run. */
const SKIPPED_KEPT = 200;
/** An edit that Amazon refused is told of for this long after its run. */
const TELL_MS = 3 * 86_400_000;

export interface AdsRuleNotice {
  runId: string;
  ruleId: string;
  companyId: string;
  channelAccountId: string;
}
export interface AdsRuleOutcome extends AdsRuleNotice {
  changes: number;
  stopped: AdsRuleStop | null;
}

/** A row that a rule looks at. */
interface Candidate {
  /** The campaign, ad group or target; of a search term, where its negative goes. */
  id: string;
  label: string;
  campaignId: string;
  pence: number | null;
  /** When a read found a value that OmniBridge had not set. */
  outsideAt: Date | null;
  sums: AdsSums | null;
}
interface Plan {
  item: Candidate;
  action: AdsRuleRunItem['action'];
  old: number | string | null;
  new: number | string | null;
  capped: boolean;
  skipped: AdsRuleSkip | null;
  edit: AdsEdit | null;
  /** Another schedule's budget is the one that this rule wants, so this rule holds it now. */
  takesOver?: true;
}
interface Evaluation {
  stopped: AdsRuleStop | null;
  range: DayRange | null;
  checked: number;
  plans: Plan[];
}
interface Morning {
  at: Date;
  /** The London day. */
  today: string;
  profile: AdsRuleProfile;
  /** What the schedules of this profile hold. */
  held: Map<string, HeldBudget>;
  others: AdsRule[];
  waitDays: number;
  maxChanges: number;
}

export class AdsRuleEngine {
  readonly #db: Kysely<MainDb>;
  readonly #changes: Pick<AdsChangeRepository, 'preview' | 'send'>;
  readonly #now: () => Date;

  constructor(
    db: Kysely<MainDb>,
    options: { changes: Pick<AdsChangeRepository, 'preview' | 'send'>; now?: () => Date },
  ) {
    this.#db = db;
    this.#changes = options.changes;
    this.#now = options.now ?? (() => new Date());
  }

  /** Whether the workspace has, or had, a rule: else there is nothing to do for it. */
  any(ctx: TenantContext): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql`
        SELECT 1 FROM app.ads_rules WHERE workspace_id = ${ctx.workspaceId}::uuid LIMIT 1`.execute(
        trx,
      );
      return rows.length > 0;
    });
  }

  /** PLAT-2: a closed workspace's rules go off, and what they asked for and is not sent goes too. */
  stopAll(ctx: TenantContext): Promise<{ ruleId: string; version: number }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ id: string; version: string }>`
        UPDATE app.ads_rules
           SET is_on = false, next_run_at = NULL, updated_at = ${this.#now()}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND is_on
        RETURNING id, version`.execute(trx);
      await withdrawRuleEdits(trx, ctx, sql`true`);
      return rows.map((r) => ({ ruleId: r.id, version: Number(r.version) }));
    });
  }

  /** The rules whose time has come, in their order. */
  due(ctx: TenantContext): Promise<{ ruleId: string; channelAccountId: string; dueAt: Date }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ rule: string; account: string; due: Date }>`
        SELECT r.id AS rule, p.channel_account_id AS account, r.next_run_at AS due
          FROM app.ads_rules r
          JOIN app.ads_profiles p ON p.workspace_id = r.workspace_id AND p.id = r.profile_id
         WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.is_on AND ${ADS_MODULE_ON(ctx)}
           AND r.next_run_at <= ${this.#now()} AND p.channel_account_id IS NOT NULL
         ORDER BY r.next_run_at, r.position, r.id`.execute(trx);
      return rows.map((r) => ({ ruleId: r.rule, channelAccountId: r.account, dueAt: r.due }));
    });
  }

  /** Runs a rule that is due. Null: it is not, or not any more. */
  run(ctx: TenantContext, ruleId: string): Promise<AdsRuleOutcome | null> {
    return this.#due(ctx, ruleId, async (trx, own, rule, profile, at) => {
      // A newer look at the figures replaces what an earlier run asked for and is not sent.
      await withdrawRuleEdits(trx, own, sql`h.rule_id = ${rule.id}::uuid`);
      const dueAt = rule.nextRunAt ?? at;
      const now = await morning(trx, own, rule, profile, at);
      if (rule.schedule.kind === 'budget_days' && !hasItsDay(rule, now.today)) {
        // The days of a schedule are over: a run only when there is something to put back.
        const runs = await putBudgetsBack(trx, own, this.#changes, profile, {
          at,
          dueAt: new Map([[rule.id, dueAt]]),
        });
        const runId = runs.get(rule.id);
        return runId === undefined ? null : { runId, changes: 0, stopped: null };
      }
      const closed = (await switchedOff(trx, own, profile)) ? ('paused' as const) : null;
      const found: Evaluation =
        closed === null
          ? await this.#evaluate(trx, own, rule, now)
          : { stopped: closed, range: null, checked: 0, plans: [] };
      const doing = found.stopped === null ? found.plans.filter((p) => p.edit !== null) : [];
      const why: AdsRuleWhy = rule.schedule.kind === 'budget_days' ? 'budget_days' : 'daily';
      const sent = new Map<Plan, string>();
      if (doing.length > 0) {
        const { ids } = await this.#changes.send(
          own,
          { ruleId: rule.id, version: rule.version, why },
          doing.flatMap((p) => (p.edit === null ? [] : [p.edit])),
          { confirmed: true },
        );
        doing.forEach((plan, i) => sent.set(plan, ids[i] ?? ''));
      }
      if (why === 'budget_days') await hold(trx, own, rule, now, found, sent);
      const runId = await insertRun(trx, own, rule, {
        ...resultOf(found, sent),
        dry: false,
        dueAt,
        at,
      });
      return { runId, changes: doing.length, stopped: found.stopped };
    });
  }

  /** The run could not be made at all, after every try. */
  failed(ctx: TenantContext, ruleId: string): Promise<AdsRuleOutcome | null> {
    return this.#due(ctx, ruleId, async (trx, own, rule, _profile, at) => {
      const runId = await insertRun(trx, own, rule, {
        ...NO_ITEMS,
        state: 'stopped',
        stopped: 'failed',
        dry: false,
        dueAt: rule.nextRunAt,
        at,
      });
      return { runId, changes: 0, stopped: 'failed' };
    });
  }

  /** Works out a dry run that `AdsRuleRepository.dryRun` noted. */
  tryOut(ctx: TenantContext, runId: string): Promise<void> {
    return this.#trying(ctx, runId, async (trx, own, rule, version, at) => {
      if (rule === undefined || rule.version !== version) return stoppedBy('rule_changed');
      const profile = await lockRuleProfile(trx, own, rule.profileId);
      if (profile === undefined) return stoppedBy('failed');
      const now = await morning(trx, own, rule, profile, at);
      return this.#evaluate(trx, own, rule, now);
    });
  }

  tryOutFailed(ctx: TenantContext, runId: string): Promise<void> {
    return this.#trying(ctx, runId, () => Promise.resolve(stoppedBy('failed')));
  }

  /**
   * ADR-121 (8), daily: the run log older than 13 months, its items first. The edits are a log of
   * their own, and what a weekday budget goes back to is not in either, so both stay.
   */
  dropOldRuns(ctx: TenantContext): Promise<number> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const old = sql`SELECT u.id FROM app.ads_rule_runs u
        WHERE u.workspace_id = ${own.workspaceId}::uuid AND u.state <> 'running'
          AND u.started_at < ${this.#now()}::timestamptz - interval '13 months'`;
      await sql`DELETE FROM app.ads_rule_run_items i
                 WHERE i.workspace_id = ${own.workspaceId}::uuid
                   AND i.run_id IN (${old})`.execute(trx);
      const { numAffectedRows } = await sql`
        DELETE FROM app.ads_rule_runs r
         WHERE r.workspace_id = ${own.workspaceId}::uuid AND r.id IN (${old})`.execute(trx);
      return Number(numAffectedRows ?? 0);
    });
  }

  /**
   * Hourly: usual budgets that are still to be put back, and the runs with an edit that Amazon
   * refused, each once, for the admins.
   */
  care(ctx: TenantContext): Promise<AdsRuleNotice[]> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const { rows: holding } = await sql<{ id: string }>`
        SELECT DISTINCT profile_id AS id FROM app.ads_rule_budgets
         WHERE workspace_id = ${own.workspaceId}::uuid ORDER BY 1`.execute(trx);
      const at = this.#now();
      for (const { id } of holding) {
        const profile = await lockRuleProfile(trx, own, id);
        if (profile !== undefined) await putBudgetsBack(trx, own, this.#changes, profile, { at });
      }
      const { rows } = await sql<{ run: string; rule: string; company: string; account: string }>`
        UPDATE app.ads_rule_runs u SET refusal_told = true
          FROM app.ads_profiles p
         WHERE u.workspace_id = ${own.workspaceId}::uuid AND NOT u.dry AND NOT u.refusal_told
           AND u.started_at > ${new Date(at.getTime() - TELL_MS)}
           AND p.workspace_id = u.workspace_id AND p.id = u.profile_id
           AND p.channel_account_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM app.ads_rule_run_items i
               JOIN app.ads_changes h ON h.workspace_id = i.workspace_id AND h.id = i.change_id
              WHERE i.workspace_id = u.workspace_id AND i.run_id = u.id
                AND h.problem IN ('refused_by_amazon', 'read_only', 'not_confirmed'))
        RETURNING u.id AS run, u.rule_id AS rule, u.company_id AS company,
                  p.channel_account_id AS account`.execute(trx);
      return rows.map((r) => ({
        runId: r.run,
        ruleId: r.rule,
        companyId: r.company,
        channelAccountId: r.account,
      }));
    });
  }

  // ---- One run ---------------------------------------------------------------------------------

  /** Under the profile's lock: only while the rule is due, and then its next time is set. */
  #due(
    ctx: TenantContext,
    ruleId: string,
    fn: (
      trx: Trx,
      own: TenantContext,
      rule: AdsRule,
      profile: AdsRuleProfile,
      at: Date,
    ) => Promise<Pick<AdsRuleOutcome, 'runId' | 'changes' | 'stopped'> | null>,
  ): Promise<AdsRuleOutcome | null> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const at = this.#now();
      const read = async () =>
        (
          await readRules(
            trx,
            own,
            sql`r.id = ${ruleId}::uuid AND r.next_run_at <= ${at} AND ${ADS_MODULE_ON(own)}`,
          )
        )[0];
      const seen = await read();
      if (seen === undefined) return null;
      const profile = await lockRuleProfile(trx, own, seen.profileId);
      const rule = await read();
      if (rule === undefined || profile === undefined || profile.channelAccountId === null) {
        return null;
      }
      const done = await fn(trx, own, rule, profile, at);
      await sql`
        UPDATE app.ads_rules SET next_run_at = ${adsRuleNextRun(rule.schedule, at)}
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${ruleId}::uuid`.execute(trx);
      return (
        done && {
          ...done,
          ruleId,
          companyId: profile.companyId,
          channelAccountId: profile.channelAccountId,
        }
      );
    });
  }

  #trying(
    ctx: TenantContext,
    runId: string,
    fn: (
      trx: Trx,
      own: TenantContext,
      rule: AdsRule | undefined,
      version: number,
      at: Date,
    ) => Promise<Evaluation>,
  ): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const [run] = await readRuns(
        trx,
        own,
        sql`u.id = ${runId}::uuid AND u.dry AND u.state = 'running'`,
      );
      if (run === undefined) return;
      const [rule] = await readRules(
        trx,
        own,
        sql`r.id = ${run.ruleId}::uuid AND r.position IS NOT NULL`,
      );
      const at = this.#now();
      const found = await fn(trx, own, rule, run.ruleVersion, at);
      const r = resultOf(found, null);
      const { numAffectedRows } = await sql`
        UPDATE app.ads_rule_runs
           SET state = ${r.state}, stopped = ${r.stopped}, from_day = ${r.range?.from ?? null}::date,
               to_day = ${r.range?.to ?? null}::date, items_checked = ${r.itemsChecked},
               items_matched = ${r.itemsMatched}, changes = ${r.changes}, finished_at = ${at}
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${runId}::uuid
           AND state = 'running'`.execute(trx);
      // Another worker finished it while this one waited for the profile.
      if (Number(numAffectedRows ?? 0n) === 0 || rule === undefined) return;
      await insertItems(trx, own, rule, runId, r.items);
    });
  }

  /** What a rule would change now: the same for a dry run and a real one. */
  async #evaluate(trx: Trx, ctx: TenantContext, rule: AdsRule, now: Morning): Promise<Evaluation> {
    if (!now.profile.writable) return stoppedBy('failed');
    let range: DayRange | null = null;
    if (rule.schedule.kind === 'daily') {
      const days = await readable(trx, ctx, rule, now);
      if (typeof days === 'string') return stoppedBy(days);
      range = days;
    }
    const all = await candidates(trx, ctx, rule, range);
    const matched = matching(rule, all);
    const plans =
      rule.schedule.kind === 'budget_days'
        ? await planBudgets(trx, ctx, rule, now, matched)
        : rule.action.kind === 'add_negative_exact'
          ? await planNegatives(trx, ctx, rule, now, matched)
          : await planValues(trx, ctx, rule, now, matched);
    // The edits' own rules have the last word, so what is sent is never refused as a whole.
    const doing = plans.filter((p) => p.edit !== null);
    if (doing.length > 0) {
      const { items } = await this.#changes.preview(
        ctx,
        doing.flatMap((p) => (p.edit === null ? [] : [p.edit])),
      );
      doing.forEach((plan, i) => {
        const problem = items[i]?.problem ?? null;
        if (problem !== null) leave(plan, SKIP_FOR[problem]);
      });
    }
    const n = plans.filter((p) => p.edit !== null).length;
    return {
      stopped: n > now.maxChanges ? 'too_many_changes' : null,
      range,
      checked: all.length,
      plans,
    };
  }
}

// ---- What a run looks at ---------------------------------------------------------------------------

const hasItsDay = (rule: AdsRule, today: string) =>
  schedules({ ...rule, campaignIds: null }, '', today);

async function morning(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  profile: AdsRuleProfile,
  at: Date,
): Promise<Morning> {
  const { ruleWaitDays, ruleMaxChanges } = await readSettings(trx, ctx);
  return {
    at,
    today: londonDate(at),
    profile,
    held: await readHeld(trx, ctx, profile.id),
    others: (await readRulesOn(trx, ctx, profile.id)).filter((r) => r.id !== rule.id),
    waitDays: ruleWaitDays,
    maxChanges: ruleMaxChanges,
  };
}

/** The kill switch of the account, or the platform's maintenance switch (SAFE-2, SAFE-3). */
async function switchedOff(
  trx: Trx,
  ctx: TenantContext,
  profile: AdsRuleProfile,
): Promise<boolean> {
  const { rows } = await sql<{ closed: boolean }>`
    SELECT (SELECT maintenance FROM app.maintenance_state()) OR NOT EXISTS (
      SELECT 1 FROM app.channel_accounts a
       WHERE a.workspace_id = ${ctx.workspaceId}::uuid
         AND a.id = ${profile.channelAccountId}::uuid AND a.paused_at IS NULL) AS closed`.execute(
    trx,
  );
  return rows[0]?.closed !== false;
}

const isNegative = (rule: AdsRule) => rule.action.kind === 'add_negative_exact';

/** The days a rule adds up, or why it cannot: never on old figures, never with days missing. */
async function readable(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  { at, today, profile }: Pick<Morning, 'at' | 'today' | 'profile'>,
): Promise<DayRange | 'old_data' | 'missing_data'> {
  const dataset = isNegative(rule)
    ? 'search_terms'
    : rule.appliesTo === 'campaigns'
      ? 'campaigns'
      : 'targets';
  const { rows } = await sql<{ from_day: string; to_day: string }>`
    SELECT from_day::text AS from_day, to_day::text AS to_day FROM app.ads_coverage
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profile.id}::uuid
       AND dataset = ${dataset}`.execute(trx);
  const [days] = rows;
  if (days === undefined || profile.structureReadAt === null) return 'missing_data';
  const oldest = at.getTime() - OLD_DAYS * 86_400_000;
  if (days.to_day < addDays(today, -OLD_DAYS) || profile.structureReadAt.getTime() < oldest) {
    return 'old_data';
  }
  const yesterday = addDays(today, -1);
  const range = adsRuleRange(rule.lookbackDays, days.to_day < yesterday ? days.to_day : yesterday);
  return range.from < days.from_day ? 'missing_data' : range;
}

const SUMS = sql.join(
  (['impressions', 'clicks', 'spend_pence', 'sales_pence', 'orders', 'units'] as const).map(
    (m) => sql`sum(${sql.ref(`d.${m}`)})::text AS ${sql.id(m)}`,
  ),
);

/**
 * What a rule looks at: on, with everything above it on, of a kind its action can change, and with
 * figures in the range. A row without figures is no data, so it is never judged. `ids`: only these.
 */
async function candidates(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  range: DayRange | null,
  ids?: readonly string[],
): Promise<Candidate[]> {
  const days = (table: string, by: RawBuilder<unknown>, more = sql``) => sql`(
    SELECT ${by} AS item, ${SUMS} ${more} FROM ${sql.table(`app.${table}`)} d
     WHERE d.workspace_id = ${ctx.workspaceId}::uuid AND d.profile_id = ${rule.profileId}::uuid
       AND d.day BETWEEN ${range?.from ?? null}::date AND ${range?.to ?? null}::date`;
  const inScope = sql`c.workspace_id = ${ctx.workspaceId}::uuid
    AND c.profile_id = ${rule.profileId}::uuid AND c.state = 'enabled'
    AND ${rule.campaignIds === null ? sql`true` : sql`c.id = ANY (${rule.campaignIds}::uuid[])`}`;
  const only = (column: string) =>
    ids === undefined ? sql`true` : sql`${sql.ref(column)} = ANY (${[...ids]}::uuid[])`;
  const groupJoin = (alias: string) =>
    sql`app.ads_ad_groups g ON g.workspace_id = ${sql.ref(`${alias}.workspace_id`)}
      AND g.profile_id = ${sql.ref(`${alias}.profile_id`)}`;
  // Amazon lets us change bids, keywords and negatives of Sponsored Products only (AD-2).
  const products = sql`c.ad_product = 'sponsored_products'`;
  const daily = rule.action.kind === 'set_budget' ? sql`c.budget_period = 'daily'` : sql`true`;

  let from: RawBuilder<unknown>;
  if (range === null) {
    from = sql`
      SELECT c.id, c.name AS label, c.id AS campaign_id, c.budget_pence::text AS pence,
             c.changed_outside_at AS outside_at
        FROM app.ads_campaigns c WHERE ${inScope} AND ${daily} AND ${only('c.id')}`;
  } else if (isNegative(rule)) {
    const place = rule.appliesTo === 'campaigns' ? sql`d.campaign_id` : sql`d.ad_group_id`;
    from = sql`
      SELECT f.item AS id, f.term AS label, c.id AS campaign_id, NULL AS pence,
             NULL::timestamptz AS outside_at, f.*
        FROM ${days('ads_term_days', place, sql`, d.campaign_id AS in_campaign, min(d.term) AS term`)}
               AND ${place} IS NOT NULL GROUP BY ${place}, d.campaign_id, lower(d.term)) f
        JOIN app.ads_campaigns c ON c.id = f.in_campaign
        ${
          rule.appliesTo === 'campaigns'
            ? sql``
            : sql`JOIN ${groupJoin('c')} AND g.id = f.item AND g.state = 'enabled'`
        }
       WHERE ${inScope} AND ${products}`;
  } else if (rule.appliesTo === 'campaigns') {
    from = sql`
      SELECT c.id, c.name AS label, c.id AS campaign_id, c.budget_pence::text AS pence,
             c.changed_outside_at AS outside_at, f.*
        FROM app.ads_campaigns c
        JOIN ${days('ads_campaign_days', sql`d.campaign_id`)} GROUP BY 1) f ON f.item = c.id
       WHERE ${inScope} AND ${daily} AND ${only('c.id')}`;
  } else if (rule.appliesTo === 'ad_groups') {
    from = sql`
      SELECT g.id, g.name AS label, c.id AS campaign_id, g.default_bid_pence::text AS pence,
             g.changed_outside_at AS outside_at, f.*
        FROM app.ads_campaigns c
        JOIN ${groupJoin('c')} AND g.campaign_id = c.id AND g.state = 'enabled'
        JOIN ${days('ads_target_days', sql`d.ad_group_id`)} GROUP BY 1) f ON f.item = g.id
       WHERE ${inScope} AND ${products} AND ${only('g.id')}`;
  } else {
    from = sql`
      SELECT t.id, t.text AS label, c.id AS campaign_id, t.bid_pence::text AS pence,
             t.changed_outside_at AS outside_at, f.*
        FROM app.ads_campaigns c
        JOIN app.ads_targets t ON t.workspace_id = c.workspace_id AND t.profile_id = c.profile_id
         AND t.campaign_id = c.id AND NOT t.negative AND t.state = 'enabled'
        LEFT JOIN ${groupJoin('t')} AND g.id = t.ad_group_id
        JOIN ${days('ads_target_days', sql`d.target_id`)} GROUP BY 1) f ON f.item = t.id
       WHERE ${inScope} AND ${products} AND coalesce(g.state, 'enabled') = 'enabled'
         AND ${only('t.id')}`;
  }
  const { rows } = await sql<{
    id: string;
    label: string;
    campaign_id: string;
    pence: string | null;
    outside_at: Date | null;
    impressions?: string;
    clicks?: string;
    spend_pence?: string;
    sales_pence?: string;
    orders?: string;
    units?: string;
  }>`SELECT * FROM (${from}) x ORDER BY x.campaign_id, x.id, x.label`.execute(trx);
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    campaignId: r.campaign_id,
    pence: r.pence === null ? null : Number(r.pence),
    outsideAt: r.outside_at,
    sums:
      r.spend_pence === undefined || r.sales_pence === undefined
        ? null
        : {
            impressions: Number(r.impressions),
            clicks: Number(r.clicks),
            spend: BigInt(r.spend_pence),
            sales: BigInt(r.sales_pence),
            orders: Number(r.orders),
            units: Number(r.units),
          },
  }));
}

/** A budget by day of the week takes every campaign it looks at. */
const matching = (rule: AdsRule, all: readonly Candidate[]) =>
  all.filter((c) => c.sums === null || adsRuleMatches(rule.conditions, c.sums));

/** The items that another rule of the profile has: pause wins, then the first in the list. */
async function takenByOthers(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  now: Morning,
  items: readonly Candidate[],
): Promise<Set<string>> {
  const wantsOf = (r: AdsRule) => ({
    ruleId: r.id,
    position: r.position,
    wants: r.action.kind === 'pause' ? ('pause' as const) : ('other' as const),
  });
  const wanted = new Map(items.map((i) => [i.id, [wantsOf(rule)]]));
  const ids = items.map((i) => i.id);
  for (const other of ids.length === 0 ? [] : now.others) {
    if (other.appliesTo !== rule.appliesTo || isNegative(other)) continue;
    let theirs: string[];
    if (other.schedule.kind === 'budget_days') {
      theirs = ids.filter((id) => schedules(other, id, now.today));
    } else {
      const range = await readable(trx, ctx, other, now);
      // It cannot run itself, so it wants nothing.
      if (typeof range === 'string') continue;
      theirs = matching(other, await candidates(trx, ctx, other, range, ids)).map((c) => c.id);
    }
    for (const id of theirs) wanted.get(id)?.push(wantsOf(other));
  }
  return new Set(
    [...wanted].flatMap(([id, wants]) => (adsRuleWinner(wants)?.ruleId === rule.id ? [] : [id])),
  );
}

/** Items that a person or a daily rule changed within the days of the setting. */
async function changedRecently(
  trx: Trx,
  ctx: TenantContext,
  now: Morning,
  items: readonly Candidate[],
): Promise<Map<string, 'user' | 'rule'>> {
  const { rows } = await sql<{ item: string; person: boolean }>`
    SELECT ${ADS_CHANGE_ITEM('h')} AS item, bool_or(h.user_id IS NOT NULL) AS person
      FROM app.ads_changes h
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid
       AND ${ADS_CHANGE_ITEM('h')} = ANY (${items.map((i) => i.id)}::uuid[])
       AND h.created_at >= ${since(now)} AND (h.problem IS NULL OR h.problem = 'not_confirmed')
       AND (h.rule_why IS NULL OR h.rule_why = 'daily')
       -- An addition is about its own row, once there is one, and not about where it went.
       AND (h.kind NOT IN ('keyword_add', 'negative_add') OR h.target_id IS NOT NULL)
     GROUP BY 1`.execute(trx);
  return new Map(rows.map((r) => [r.item, r.person ? 'user' : 'rule']));
}
/** The first moment that still counts: a change on the 1st may be followed by one on the 8th. */
const since = (now: Morning) => londonInstant(addDays(now.today, 1 - now.waitDays), '00:00');

// ---- What becomes of each item ---------------------------------------------------------------------

const planOf = (item: Candidate, action: Plan['action'], old: number | string | null): Plan => ({
  item,
  action,
  old,
  new: null,
  capped: false,
  skipped: null,
  edit: null,
});

const leave = (plan: Plan, skipped: AdsRuleSkip): Plan =>
  Object.assign(plan, { new: null, capped: false, skipped, edit: null });

const SKIP_FOR: Readonly<Record<AdsEditProblem, AdsRuleSkip>> = {
  not_found: 'no_change',
  out_of_range: 'at_limit',
  not_supported: 'no_change',
  read_only: 'no_change',
  already_there: 'no_change',
  no_change: 'no_change',
  changed_at_amazon: 'changed_by_somebody',
  refused_by_amazon: 'no_change',
  not_confirmed: 'no_change',
  rule_stopped: 'no_change',
};

function moveOf(rule: AdsRule, now: { pence: number | null }): AdsRuleMove {
  if (rule.action.kind === 'add_negative_exact') throw new Error('A negative moves nothing');
  return adsRuleMove(rule.action, rule, { pence: now.pence, state: 'enabled' });
}

async function planValues(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  now: Morning,
  items: readonly Candidate[],
): Promise<Plan[]> {
  const taken = await takenByOthers(trx, ctx, rule, now, items);
  const recent = await changedRecently(trx, ctx, now, items);
  const { kind } = rule.action;
  const action = kind === 'pause' ? 'pause' : kind === 'set_budget' ? 'budget' : 'bid';
  return items.map((item) => {
    const plan = planOf(item, action, kind === 'pause' ? 'enabled' : item.pence);
    if (
      recent.get(item.id) === 'user' ||
      (item.outsideAt !== null && item.outsideAt >= since(now))
    ) {
      return leave(plan, 'changed_by_somebody');
    }
    if (recent.has(item.id)) return leave(plan, 'changed_recently');
    if (taken.has(item.id) || (kind === 'set_budget' && now.held.has(item.id))) {
      return leave(plan, 'other_rule');
    }
    const move = moveOf(rule, item);
    if ('skipped' in move) return leave(plan, move.skipped);
    const campaign = rule.appliesTo === 'campaigns';
    if ('state' in move) {
      plan.new = move.state;
      plan.edit = {
        kind: campaign ? 'campaign_state' : 'target_state',
        id: item.id,
        from: { pence: null, word: 'enabled' },
        to: { pence: null, word: move.state },
        text: null,
      };
      return plan;
    }
    plan.new = move.pence;
    plan.capped = move.capped;
    plan.edit = {
      kind: campaign
        ? 'campaign_budget'
        : rule.appliesTo === 'ad_groups'
          ? 'ad_group_bid'
          : 'target_bid',
      id: item.id,
      from: { pence: item.pence, word: null },
      to: { pence: move.pence, word: null },
      text: null,
    };
    return plan;
  });
}

/** A day of the schedule. A dry run shows such a day, whatever day it is. */
async function planBudgets(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  now: Morning,
  items: readonly Candidate[],
): Promise<Plan[]> {
  const taken = await takenByOthers(trx, ctx, rule, now, items);
  const recent = await changedRecently(trx, ctx, now, items);
  return items.map((item) => {
    const plan = planOf(item, 'budget', item.pence);
    const held = now.held.get(item.id);
    if (taken.has(item.id)) return leave(plan, 'other_rule');
    if (held?.leftAlone === true && held.ruleId === rule.id) {
      return leave(plan, 'changed_by_somebody');
    }
    if (held !== undefined && held.changeId !== null) {
      return leave(plan, held.ruleId === rule.id ? 'no_change' : 'other_rule');
    }
    if (held === undefined && recent.get(item.id) === 'rule') {
      return leave(plan, 'changed_recently');
    }
    const usual = held === undefined || held.leftAlone ? item.pence : held.usual;
    const move = moveOf(rule, { pence: usual });
    // Within the cap nothing is left of it: the usual budget then, also after another schedule.
    const to = 'pence' in move ? move.pence : usual;
    if (item.pence === null || to === null || to === item.pence) {
      if (held !== undefined && held.ruleId !== rule.id && !held.leftAlone && 'pence' in move) {
        plan.takesOver = true;
      }
      return leave(plan, 'skipped' in move ? move.skipped : 'no_change');
    }
    plan.new = to;
    plan.capped = 'pence' in move && move.capped;
    plan.edit = budgetEdit(item.id, item.pence, to);
    return plan;
  });
}

async function planNegatives(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  now: Morning,
  items: readonly Candidate[],
): Promise<Plan[]> {
  const words = items.filter((i) => adsTermAllowed(i.label));
  const there = await readNegatives(
    trx,
    ctx,
    words.map((i) => i.campaignId),
  );
  const { rows } = await sql<{ place: string; text: string }>`
    SELECT coalesce(h.ad_group_id, h.campaign_id) AS place, h.text FROM app.ads_changes h
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.profile_id = ${rule.profileId}::uuid
       AND h.kind = 'negative_add' AND h.rule_why = 'daily' AND h.created_at >= ${since(now)}
       AND (h.problem IS NULL OR h.problem = 'not_confirmed')`.execute(trx);
  const recent = new Set(rows.map((r) => `${r.place} ${adsKeywordKey(r.text)}`));
  const { rows: gone } = await sql<{ place: string; text: string; matchType: AdsMatchType | null }>`
    SELECT coalesce(t.ad_group_id, t.campaign_id) AS place, t.text, t.match_type AS "matchType"
      FROM app.ads_targets t
     WHERE t.workspace_id = ${ctx.workspaceId}::uuid AND t.profile_id = ${rule.profileId}::uuid
       AND t.negative AND t.state = 'archived' AND t.changed_outside_at >= ${since(now)}`.execute(
    trx,
  );
  const removed = Map.groupBy(gone, (r) => r.place);
  return words.map((item) => {
    const plan = planOf(item, 'negative', null);
    const near = [...(there.get(item.id) ?? []), ...(there.get(item.campaignId) ?? [])];
    if (adsCoveredBy(item.label, near)) return leave(plan, 'no_change');
    // Somebody wanted adverts for it again.
    if (adsCoveredBy(item.label, removed.get(item.id) ?? [])) {
      return leave(plan, 'changed_by_somebody');
    }
    if (recent.has(`${item.id} ${adsKeywordKey(item.label)}`)) {
      return leave(plan, 'changed_recently');
    }
    plan.edit = {
      kind: 'negative_add',
      id: item.id,
      from: { pence: null, word: null },
      to: { pence: null, word: 'exact' },
      text: item.label.trim(),
    };
    return plan;
  });
}

// ---- What is kept of it ----------------------------------------------------------------------------

const stoppedBy = (stopped: AdsRuleStop): Evaluation => ({
  stopped,
  range: null,
  checked: 0,
  plans: [],
});

/** `sent`: the edits of a real run; null for a dry one, which says what it would change. */
function resultOf(found: Evaluation, sent: ReadonlyMap<Plan, string> | null): AdsRunResult {
  const doing = found.plans.filter((p) => p.skipped === null);
  const left = found.plans.filter((p) => p.skipped !== null).slice(0, SKIPPED_KEPT);
  // A real run that stopped changed nothing, so its log has no changes in it.
  const kept = found.stopped === null ? doing : sent === null ? doing.slice(0, SKIPPED_KEPT) : [];
  return {
    state: found.stopped === null ? 'done' : 'stopped',
    stopped: found.stopped,
    range: found.range,
    itemsChecked: found.checked,
    itemsMatched: found.plans.length,
    changes: sent === null ? doing.length : sent.size,
    items: [...kept, ...left].map((p): AdsRunItemInput => ({
      label: p.item.label,
      campaignId: p.item.campaignId,
      action: p.action,
      old: p.old,
      new: p.new,
      sums: p.item.sums,
      capped: p.capped,
      skipped: p.skipped,
      changeId: sent?.get(p) ?? null,
    })),
  };
}

/** The budgets that this run set are held by the rule until its days are over. */
async function hold(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  now: Morning,
  found: Evaluation,
  sent: ReadonlyMap<Plan, string>,
): Promise<void> {
  for (const [{ item, edit }, changeId] of sent) {
    const set = edit?.to.pence ?? null;
    if (item.pence === null || set === null) continue;
    const before = now.held.get(item.id);
    now.held.set(item.id, {
      campaignId: item.id,
      name: item.label,
      ruleId: rule.id,
      usual: before === undefined || before.leftAlone ? item.pence : before.usual,
      now: item.pence,
      set,
      changeId,
      leftAlone: false,
      restoredOn: null,
      stored: item.pence,
    });
  }
  for (const { item, takesOver } of found.stopped === null ? found.plans : []) {
    const before = now.held.get(item.id);
    if (takesOver && before !== undefined) before.ruleId = rule.id;
  }
  await storeHeld(trx, ctx, now.profile, [...now.held.values()]);
}
