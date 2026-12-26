import { randomUUID } from 'node:crypto';
import type {
  AdsEditProblem,
  AdsMetrics,
  AdsRuleAction,
  AdsRuleCondition,
  AdsRuleSchedule,
  AdsSums,
  DayRange,
  TenantContext,
} from '@omnibridge/core';
import { sql, type RawBuilder } from 'kysely';
import { WRITABLE, type AdsChangeState } from './ads-changes.ts';
import { one, type Trx } from './finance-shared.ts';

/*
 * What the rules' list, their runs and the budgets they hold share (T-1903: AD-3, ADR-116 15).
 * Migration 0115 says what the tables are for.
 */

export interface AdsRuleInput {
  name: string;
  appliesTo: 'campaigns' | 'ad_groups' | 'targets';
  /** Null: every campaign of the profile, new ones too. */
  campaignIds: string[] | null;
  conditions: AdsRuleCondition[];
  lookbackDays: number;
  action: AdsRuleAction;
  schedule: AdsRuleSchedule;
  maxChangeBp: number;
  minBidPence: number;
  maxBidPence: number;
}

export interface AdsRule extends AdsRuleInput {
  id: string;
  profileId: string;
  companyId: string;
  /** 0: deleted. */
  position: number;
  on: boolean;
  version: number;
  /** The newest finished dry run of this version. */
  dryRun: { runId: string; at: Date } | null;
  nextRunAt: Date | null;
  lastRun: { id: string; at: Date; state: AdsRuleRunState } | null;
}

export type AdsRuleRunState = 'running' | 'done' | 'stopped';
export type AdsRuleStop =
  'old_data' | 'missing_data' | 'too_many_changes' | 'paused' | 'rule_changed' | 'failed';
export type AdsRuleSkip =
  'changed_recently' | 'changed_by_somebody' | 'other_rule' | 'no_change' | 'at_limit';

export interface AdsRuleRun {
  id: string;
  ruleId: string;
  ruleName: string;
  ruleVersion: number;
  dry: boolean;
  state: AdsRuleRunState;
  stopped: AdsRuleStop | null;
  range: DayRange | null;
  itemsChecked: number;
  itemsMatched: number;
  changes: number;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface AdsRuleRunItem {
  label: string;
  campaign: { id: string; name: string };
  action: 'bid' | 'pause' | 'budget' | 'negative';
  old: number | string | null;
  new: number | string | null;
  metrics: AdsMetrics | null;
  capped: boolean;
  skipped: AdsRuleSkip | null;
  changeId: string | null;
  state: AdsChangeState | null;
  problem: AdsEditProblem | null;
}

/** An item of a run as it is stored. */
export interface AdsRunItemInput {
  label: string;
  campaignId: string;
  action: AdsRuleRunItem['action'];
  old: number | string | null;
  new: number | string | null;
  sums: AdsSums | null;
  capped: boolean;
  skipped: AdsRuleSkip | null;
  changeId: string | null;
}

export interface AdsRuleProfile {
  id: string;
  companyId: string;
  channelAccountId: string | null;
  writable: boolean;
  structureReadAt: Date | null;
}

/** The profile first, as every job and edit does, so its rules and values stand still. */
export async function lockRuleProfile(
  trx: Trx,
  ctx: TenantContext,
  profileId: string,
): Promise<AdsRuleProfile | undefined> {
  const { rows } = await sql<{
    id: string;
    company_id: string;
    channel_account_id: string | null;
    writable: boolean;
    structure_read_at: Date | null;
  }>`
    SELECT p.id, p.company_id, p.channel_account_id, ${WRITABLE} AS writable, p.structure_read_at
      FROM app.ads_profiles p
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${profileId}::uuid
       FOR UPDATE OF p`.execute(trx);
  const [row] = rows;
  return (
    row && {
      id: row.id,
      companyId: row.company_id,
      channelAccountId: row.channel_account_id,
      writable: row.writable,
      structureReadAt: row.structure_read_at,
    }
  );
}

/** Rules by their place; `r` is app.ads_rules. Deleted ones only when `which` asks for them. */
export async function readRules(
  trx: Trx,
  ctx: TenantContext,
  which: RawBuilder<unknown>,
): Promise<AdsRule[]> {
  const { rows } = await sql<{
    id: string;
    profile_id: string;
    company_id: string;
    name: string;
    applies_to: AdsRuleInput['appliesTo'];
    campaign_ids: string[] | null;
    conditions: AdsRuleCondition[];
    lookback_days: number;
    action: AdsRuleAction;
    schedule: AdsRuleSchedule;
    max_change_bp: number;
    min_bid_pence: number;
    max_bid_pence: number;
    position: number;
    is_on: boolean;
    version: number;
    next_run_at: Date | null;
    dry_id: string | null;
    dry_at: Date | null;
    last_id: string | null;
    last_at: Date | null;
    last_state: AdsRuleRunState | null;
  }>`
    SELECT r.id, r.profile_id, r.company_id, r.name, r.applies_to, r.conditions, r.action,
           r.schedule, r.is_on, r.next_run_at, r.lookback_days::integer AS lookback_days,
           r.max_change_bp::integer AS max_change_bp, r.min_bid_pence::integer AS min_bid_pence,
           r.max_bid_pence::integer AS max_bid_pence, r.version::integer AS version,
           coalesce(r.position, 0)::integer AS position,
           CASE WHEN NOT r.all_campaigns THEN ARRAY (
             SELECT x.campaign_id::text FROM app.ads_rule_campaigns x
              WHERE x.workspace_id = r.workspace_id AND x.rule_id = r.id ORDER BY 1) END
             AS campaign_ids,
           d.id AS dry_id, d.finished_at AS dry_at,
           l.id AS last_id, l.started_at AS last_at, l.state AS last_state
      FROM app.ads_rules r
      LEFT JOIN LATERAL (
        SELECT u.id, u.finished_at FROM app.ads_rule_runs u
         WHERE u.workspace_id = r.workspace_id AND u.rule_id = r.id AND u.dry
           AND u.rule_version = r.version AND u.state = 'done'
         ORDER BY u.started_at DESC LIMIT 1) d ON true
      LEFT JOIN LATERAL (
        SELECT u.id, u.started_at, u.state FROM app.ads_rule_runs u
         WHERE u.workspace_id = r.workspace_id AND u.rule_id = r.id AND NOT u.dry
         ORDER BY u.started_at DESC LIMIT 1) l ON true
     WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND ${which}
     ORDER BY r.profile_id, r.position, r.id`.execute(trx);
  return rows.map((r) => ({
    id: r.id,
    profileId: r.profile_id,
    companyId: r.company_id,
    name: r.name,
    appliesTo: r.applies_to,
    campaignIds: r.campaign_ids,
    conditions: r.conditions,
    lookbackDays: r.lookback_days,
    action: r.action,
    schedule: r.schedule,
    maxChangeBp: r.max_change_bp,
    minBidPence: r.min_bid_pence,
    maxBidPence: r.max_bid_pence,
    position: r.position,
    on: r.is_on,
    version: r.version,
    nextRunAt: r.next_run_at,
    dryRun: r.dry_id === null || r.dry_at === null ? null : { runId: r.dry_id, at: r.dry_at },
    lastRun:
      r.last_id === null || r.last_at === null || r.last_state === null
        ? null
        : { id: r.last_id, at: r.last_at, state: r.last_state },
  }));
}

/** The rules that are on, of one profile, in their order. */
export const readRulesOn = (trx: Trx, ctx: TenantContext, profileId: string) =>
  readRules(trx, ctx, sql`r.profile_id = ${profileId}::uuid AND r.is_on`);

export interface AdsRunResult {
  state: AdsRuleRunState;
  stopped: AdsRuleStop | null;
  range: DayRange | null;
  itemsChecked: number;
  itemsMatched: number;
  changes: number;
  items: readonly AdsRunItemInput[];
}
export const NO_ITEMS = {
  range: null,
  itemsChecked: 0,
  itemsMatched: 0,
  changes: 0,
  items: [],
} as const;

export async function insertRun(
  trx: Trx,
  ctx: TenantContext,
  rule: AdsRule,
  run: AdsRunResult & { dry: boolean; dueAt: Date | null; at: Date },
): Promise<string> {
  const id = randomUUID();
  await sql`
    INSERT INTO app.ads_rule_runs (workspace_id, id, company_id, profile_id, rule_id, rule_name,
      rule_version, dry, due_at, state, stopped, from_day, to_day, items_checked, items_matched,
      changes, started_at, finished_at)
    VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${rule.companyId}::uuid, ${rule.profileId}::uuid,
      ${rule.id}::uuid, ${rule.name}, ${rule.version}, ${run.dry}, ${run.dueAt}, ${run.state},
      ${run.stopped}, ${run.range?.from ?? null}::date, ${run.range?.to ?? null}::date,
      ${run.itemsChecked}, ${run.itemsMatched}, ${run.changes}, ${run.at},
      ${run.state === 'running' ? null : run.at})`.execute(trx);
  await insertItems(trx, ctx, rule, id, run.items);
  return id;
}

export async function insertItems(
  trx: Trx,
  ctx: TenantContext,
  rule: Pick<AdsRule, 'companyId' | 'profileId'>,
  runId: string,
  items: readonly AdsRunItemInput[],
): Promise<void> {
  if (items.length === 0) return;
  const split = (as: 'old' | 'new', value: number | string | null) => ({
    [`${as}_pence`]: typeof value === 'number' ? value : null,
    [`${as}_word`]: typeof value === 'string' ? value : null,
  });
  const rows = items.map((i, position) => ({
    workspace_id: ctx.workspaceId,
    run_id: runId,
    position,
    company_id: rule.companyId,
    profile_id: rule.profileId,
    label: Array.from(i.label).slice(0, 500).join(''),
    campaign_id: i.campaignId,
    action: i.action,
    ...split('old', i.old),
    ...split('new', i.new),
    impressions: i.sums?.impressions ?? null,
    clicks: i.sums?.clicks ?? null,
    spend_pence: i.sums?.spend.toString() ?? null,
    sales_pence: i.sums?.sales.toString() ?? null,
    orders: i.sums?.orders ?? null,
    units: i.sums?.units ?? null,
    capped: i.capped,
    skipped: i.skipped,
    change_id: i.changeId,
  }));
  await sql`
    INSERT INTO app.ads_rule_run_items
    SELECT x.* FROM jsonb_populate_recordset(NULL::app.ads_rule_run_items,
                                             ${JSON.stringify(rows)}::jsonb) x`.execute(trx);
}

interface RunRow {
  id: string;
  rule_id: string;
  rule_name: string;
  rule_version: number;
  dry: boolean;
  state: AdsRuleRunState;
  stopped: AdsRuleStop | null;
  from_day: string | null;
  to_day: string | null;
  items_checked: string;
  items_matched: string;
  changes: string;
  started_at: Date;
  finished_at: Date | null;
}

/** Newest first; `u` is app.ads_rule_runs. */
export async function readRuns(
  trx: Trx,
  ctx: TenantContext,
  which: RawBuilder<unknown>,
  page = { offset: 0, limit: 1 },
): Promise<AdsRuleRun[]> {
  const { rows } = await sql<RunRow>`
    SELECT u.id, u.rule_id, u.rule_name, u.rule_version::integer AS rule_version, u.dry, u.state,
           u.stopped, u.from_day::text AS from_day, u.to_day::text AS to_day, u.items_checked,
           u.items_matched, u.changes, u.started_at, u.finished_at
      FROM app.ads_rule_runs u
     WHERE u.workspace_id = ${ctx.workspaceId}::uuid AND ${which}
     ORDER BY u.started_at DESC, u.id
     LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
  return rows.map((r) => ({
    id: r.id,
    ruleId: r.rule_id,
    ruleName: r.rule_name,
    ruleVersion: r.rule_version,
    dry: r.dry,
    state: r.state,
    stopped: r.stopped,
    range: r.from_day === null || r.to_day === null ? null : { from: r.from_day, to: r.to_day },
    itemsChecked: Number(r.items_checked),
    itemsMatched: Number(r.items_matched),
    changes: Number(r.changes),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }));
}

export const countOf = async (trx: Trx, from: RawBuilder<unknown>): Promise<number> =>
  Number(one((await sql<{ n: string }>`SELECT count(*)::text AS n ${from}`.execute(trx)).rows).n);
