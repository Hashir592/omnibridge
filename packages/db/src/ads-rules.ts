import { randomUUID } from 'node:crypto';
import { adsMetrics, adsRuleNextRun, type AuditAction, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  AdsEditRefused,
  withdrawRuleEdits,
  type AdsChangeRepository,
  type AdsChangeState,
} from './ads-changes.ts';
import { putBudgetsBack } from './ads-rule-budgets.ts';
import {
  countOf,
  insertRun,
  lockRuleProfile,
  NO_ITEMS,
  readRules,
  readRuns,
  type AdsRule,
  type AdsRuleInput,
  type AdsRuleProfile,
  type AdsRuleRun,
  type AdsRuleRunItem,
  type AdsRuleSkip,
} from './ads-rule-shared.ts';
import { AuditLog } from './audit.ts';
import { FinanceRefused, one, requireCompany, type PageSlice, type Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

export type {
  AdsRule,
  AdsRuleInput,
  AdsRuleRun,
  AdsRuleRunItem,
  AdsRuleRunState,
  AdsRuleSkip,
  AdsRuleStop,
} from './ads-rule-shared.ts';

/** Rules one profile can have. */
const RULES_MAX = 200;

/** A dry run that takes longer than this is lost; the next one starts anew. */
const TRYING_MS = 3_600_000;

type Person = { userId: string; ip?: string };

/**
 * The list of advertising rules and their run log (T-1903: AD-3, AUD-1, ADR-116 15). Only admins
 * reach what changes a rule: the contract's routes say so. `AdsRuleEngine` runs them.
 */
export class AdsRuleRepository {
  readonly #db: Kysely<MainDb>;
  readonly #changes: Pick<AdsChangeRepository, 'preview' | 'send'>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(
    db: Kysely<MainDb>,
    options: { changes: Pick<AdsChangeRepository, 'preview' | 'send'>; now?: () => Date },
  ) {
    this.#db = db;
    this.#changes = options.changes;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- The list --------------------------------------------------------------------------------

  list(
    ctx: TenantContext,
    asked: { companyId?: string; profileId?: string } = {},
  ): Promise<AdsRule[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, asked.companyId);
      return readRules(
        trx,
        ctx,
        sql`r.position IS NOT NULL AND ${is('r.company_id', asked.companyId)}
            AND ${is('r.profile_id', asked.profileId)}`,
      );
    });
  }

  /** Off, and last in the list. */
  create(ctx: TenantContext, by: Person, profileId: string, input: AdsRuleInput): Promise<AdsRule> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const profile = await lockRuleProfile(trx, own, profileId);
      if (profile === undefined) throw new AdsEditRefused('not_found');
      if (!profile.writable) throw new AdsEditRefused('edit_refused');
      const place = 1 + (await inList(trx, own, profileId)).length;
      if (place > RULES_MAX) throw new AdsEditRefused('too_many_rules');
      const id = randomUUID();
      const at = this.#now();
      await sql`
        INSERT INTO app.ads_rules (workspace_id, id, company_id, profile_id, name, applies_to,
          all_campaigns, conditions, lookback_days, action, schedule, max_change_bp, min_bid_pence,
          max_bid_pence, position, created_at, updated_at)
        VALUES (${own.workspaceId}::uuid, ${id}::uuid, ${profile.companyId}::uuid,
          ${profileId}::uuid, ${sql.join(valuesOf(input))}, ${place}, ${at}, ${at})`.execute(trx);
      await saveCampaigns(trx, own, profile, id, input.campaignIds);
      const rule = await this.#rule(trx, own, id);
      await this.#record(own, by, 'advertising.rule_created', id, null, auditOf(rule));
      return rule;
    });
  }

  /** Switched off by it, until the new version had a dry run. */
  update(
    ctx: TenantContext,
    by: Person,
    id: string,
    input: AdsRuleInput,
    expectedVersion: number,
  ): Promise<AdsRule> {
    return this.#change(ctx, id, async (trx, own, before, profile) => {
      if (before.version !== expectedVersion) throw new FinanceRefused('version_conflict');
      await sql`
        UPDATE app.ads_rules
           SET (name, applies_to, all_campaigns, conditions, lookback_days, action, schedule,
                max_change_bp, min_bid_pence, max_bid_pence) = (${sql.join(valuesOf(input))}),
               version = version + 1, is_on = false, next_run_at = NULL, updated_at = ${this.#now()}
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await sql`
        DELETE FROM app.ads_rule_campaigns
         WHERE workspace_id = ${own.workspaceId}::uuid AND rule_id = ${id}::uuid`.execute(trx);
      await saveCampaigns(trx, own, profile, id, input.campaignIds);
      await this.#stopped(trx, own, id, profile);
      const rule = await this.#rule(trx, own, id);
      await this.#record(own, by, 'advertising.rule_changed', id, auditOf(before), auditOf(rule));
      return rule;
    });
  }

  /** Its runs and its edits stay, and still name it. */
  async remove(ctx: TenantContext, by: Person, id: string): Promise<void> {
    await this.#change(ctx, id, async (trx, own, before, profile) => {
      await sql`
        UPDATE app.ads_rules
           SET position = NULL, is_on = false, next_run_at = NULL, updated_at = ${this.#now()}
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await setOrder(trx, own, await inList(trx, own, profile.id));
      await this.#stopped(trx, own, id, profile);
      await this.#record(own, by, 'advertising.rule_deleted', id, auditOf(before), null);
    });
  }

  /** Every rule of the profile, in the new order. */
  order(
    ctx: TenantContext,
    by: Person,
    profileId: string,
    ids: readonly string[],
  ): Promise<AdsRule[]> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      if ((await lockRuleProfile(trx, own, profileId)) === undefined) {
        throw new AdsEditRefused('not_found');
      }
      const before = await inList(trx, own, profileId);
      if ([...before].sort().join() !== [...ids].sort().join()) {
        throw new AdsEditRefused('rules_changed');
      }
      await setOrder(trx, own, ids);
      await this.#audit.record(own, {
        action: 'advertising.rules_ordered',
        ...actorOf(by),
        entityId: profileId,
        before: { rule_ids: before },
        after: { rule_ids: [...ids] },
      });
      return readRules(trx, own, sql`r.profile_id = ${profileId}::uuid AND r.position IS NOT NULL`);
    });
  }

  /** On: only the version that had a finished dry run. Off always works, at once. */
  switch(
    ctx: TenantContext,
    by: Person,
    id: string,
    { on, expectedVersion }: { on: boolean; expectedVersion: number },
  ): Promise<AdsRule> {
    return this.#change(ctx, id, async (trx, own, before, profile) => {
      if (on && before.version !== expectedVersion) throw new FinanceRefused('version_conflict');
      if (before.on === on) return before;
      if (on && before.dryRun === null) throw new AdsEditRefused('dry_run_needed');
      const next = on ? adsRuleNextRun(before.schedule, this.#now()) : null;
      await sql`
        UPDATE app.ads_rules
           SET is_on = ${on}, next_run_at = ${next}, updated_at = ${this.#now()}
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      if (!on) await this.#stopped(trx, own, id, profile);
      const { version } = before;
      await this.#record(
        own,
        by,
        'advertising.rule_switched',
        id,
        { on: before.on, version },
        { on, version },
      );
      return this.#rule(trx, own, id);
    });
  }

  // ---- The run log -----------------------------------------------------------------------------

  /** Notes a dry run to be worked out; one of this version that still runs is answered again. */
  dryRun(
    ctx: TenantContext,
    id: string,
    expectedVersion: number,
  ): Promise<{ run: AdsRuleRun; channelAccountId: string }> {
    return this.#change(ctx, id, async (trx, own, rule, { writable, channelAccountId }) => {
      if (rule.version !== expectedVersion) throw new FinanceRefused('version_conflict');
      if (!writable || channelAccountId === null) throw new AdsEditRefused('edit_refused');
      const [running] = await readRuns(
        trx,
        own,
        sql`u.rule_id = ${id}::uuid AND u.dry AND u.state = 'running'
            AND u.rule_version = ${rule.version}
            AND u.started_at > ${new Date(this.#now().getTime() - TRYING_MS)}`,
      );
      if (running !== undefined) return { run: running, channelAccountId };
      const runId = await insertRun(trx, own, rule, {
        ...NO_ITEMS,
        state: 'running',
        stopped: null,
        dry: true,
        dueAt: null,
        at: this.#now(),
      });
      const run = one(await readRuns(trx, own, sql`u.id = ${runId}::uuid`));
      return { run, channelAccountId };
    });
  }

  /** Newest first. */
  runs(
    ctx: TenantContext,
    asked: {
      companyId?: string;
      profileId?: string;
      ruleId?: string;
      dry?: boolean;
      page: PageSlice;
    },
  ): Promise<{ items: AdsRuleRun[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, asked.companyId);
      const which = sql`${is('u.company_id', asked.companyId)}
        AND ${is('u.profile_id', asked.profileId)} AND ${is('u.rule_id', asked.ruleId)}
        AND ${asked.dry === undefined ? sql`true` : sql`u.dry = ${asked.dry}`}`;
      return {
        items: await readRuns(trx, ctx, which, asked.page),
        total: await countOf(
          trx,
          sql`FROM app.ads_rule_runs u
               WHERE u.workspace_id = ${ctx.workspaceId}::uuid AND ${which}`,
        ),
      };
    });
  }

  run(
    ctx: TenantContext,
    runId: string,
    page: PageSlice,
  ): Promise<{ run: AdsRuleRun; items: AdsRuleRunItem[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const [run] = await readRuns(trx, ctx, sql`u.id = ${runId}::uuid`);
      if (run === undefined) throw new AdsEditRefused('not_found');
      const from = sql`FROM app.ads_rule_run_items i
        WHERE i.workspace_id = ${ctx.workspaceId}::uuid AND i.run_id = ${runId}::uuid`;
      const { rows } = await sql<ItemRow>`
        SELECT x.*, c.name AS campaign, h.problem,
               CASE WHEN h.id IS NULL THEN NULL WHEN h.done_at IS NOT NULL THEN 'done'
                    WHEN h.problem IS NOT NULL THEN 'failed' WHEN w.state = 'sending' THEN 'sending'
                    ELSE 'waiting' END AS state
          FROM (SELECT i.* ${from} ORDER BY i.position
                 LIMIT ${page.limit} OFFSET ${page.offset}) x
          JOIN app.ads_campaigns c ON c.workspace_id = x.workspace_id
            AND c.profile_id = x.profile_id AND c.id = x.campaign_id
          LEFT JOIN app.ads_changes h ON h.workspace_id = x.workspace_id AND h.id = x.change_id
          LEFT JOIN app.outbound_writes w ON w.workspace_id = h.workspace_id AND w.id = h.write_id
         ORDER BY x.position`.execute(trx);
      return { run, items: rows.map(itemOf), total: await countOf(trx, from) };
    });
  }

  // ---- Shared ----------------------------------------------------------------------------------

  /** A rule of the list, read again once its profile is locked. */
  #change<T>(
    ctx: TenantContext,
    id: string,
    fn: (trx: Trx, own: TenantContext, rule: AdsRule, profile: AdsRuleProfile) => Promise<T>,
  ): Promise<T> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const { profileId } = await this.#rule(trx, own, id);
      const profile = await lockRuleProfile(trx, own, profileId);
      if (profile === undefined) throw new AdsEditRefused('not_found');
      return fn(trx, own, await this.#rule(trx, own, id), profile);
    });
  }

  async #rule(trx: Trx, ctx: TenantContext, id: string): Promise<AdsRule> {
    const [rule] = await readRules(trx, ctx, sql`r.id = ${id}::uuid AND r.position IS NOT NULL`);
    if (rule === undefined) throw new AdsEditRefused('not_found');
    return rule;
  }

  /** What it asked for and is not sent is taken back, and the usual budgets return. */
  async #stopped(
    trx: Trx,
    own: TenantContext,
    ruleId: string,
    profile: AdsRuleProfile,
  ): Promise<void> {
    await withdrawRuleEdits(trx, own, sql`h.rule_id = ${ruleId}::uuid`);
    await putBudgetsBack(trx, own, this.#changes, profile, { at: this.#now() });
  }

  async #record(
    ctx: TenantContext,
    by: Person,
    action: Extract<AuditAction, `advertising.rule_${string}`>,
    entityId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
  ): Promise<void> {
    await this.#audit.record(ctx, { action, ...actorOf(by), entityId, before, after });
  }
}

const is = (column: string, id: string | undefined): RawBuilder<unknown> =>
  id === undefined ? sql`true` : sql`${sql.ref(column)} = ${id}::uuid`;

const actorOf = ({ userId, ip }: Person) => ({
  actor: { kind: 'user' as const, userId },
  ...(ip === undefined ? {} : { ip }),
});

/** From `name` to `max_bid_pence`, as the table has them. */
const valuesOf = (r: AdsRuleInput) => [
  sql`${r.name}`,
  sql`${r.appliesTo}`,
  sql`${r.campaignIds === null}`,
  sql`${JSON.stringify(r.conditions)}::jsonb`,
  sql`${r.lookbackDays}::bigint`,
  sql`${JSON.stringify(r.action)}::jsonb`,
  sql`${JSON.stringify(r.schedule)}::jsonb`,
  sql`${r.maxChangeBp}::bigint`,
  sql`${r.minBidPence}::bigint`,
  sql`${r.maxBidPence}::bigint`,
];

/** Only campaigns of the rule's own profile. */
async function saveCampaigns(
  trx: Trx,
  ctx: TenantContext,
  profile: AdsRuleProfile,
  ruleId: string,
  campaignIds: readonly string[] | null,
): Promise<void> {
  if (campaignIds === null) return;
  const ids = [...new Set(campaignIds)];
  const { numAffectedRows } = await sql`
    INSERT INTO app.ads_rule_campaigns (workspace_id, rule_id, campaign_id, company_id, profile_id)
    SELECT c.workspace_id, ${ruleId}::uuid, c.id, c.company_id, c.profile_id
      FROM app.ads_campaigns c
     WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.profile_id = ${profile.id}::uuid
       AND c.id = ANY (${ids}::uuid[])`.execute(trx);
  if (Number(numAffectedRows ?? 0n) !== ids.length) throw new AdsEditRefused('not_found');
}

/** The IDs of a profile's rules, in their order. */
async function inList(trx: Trx, ctx: TenantContext, profileId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM app.ads_rules
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profileId}::uuid
       AND position IS NOT NULL ORDER BY position`.execute(trx);
  return rows.map((r) => r.id);
}

const setOrder = (trx: Trx, ctx: TenantContext, ids: readonly string[]) =>
  sql`
    UPDATE app.ads_rules r SET position = x.place
      FROM unnest(${[...ids]}::uuid[]) WITH ORDINALITY AS x (id, place)
     WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = x.id`.execute(trx);

/** Short texts of our own codes; the name is a person's words and stays out (AUD-3). */
function auditOf(r: AdsRule): Record<string, unknown> {
  const { action, schedule } = r;
  return {
    profile_id: r.profileId,
    applies_to: r.appliesTo,
    campaign_ids: r.campaignIds ?? 'all',
    conditions: r.conditions.map((c) => `${c.metric} ${c.is} ${String(c.value)}`),
    lookback_days: r.lookbackDays,
    action: action.kind,
    ...('percentBp' in action ? { percent_bp: action.percentBp } : {}),
    ...('amountPence' in action ? { amount_pence: action.amountPence } : {}),
    schedule:
      schedule.kind === 'daily' ? `daily ${schedule.time}` : `days ${schedule.days.join(', ')}`,
    max_change_bp: r.maxChangeBp,
    min_bid_pence: r.minBidPence,
    max_bid_pence: r.maxBidPence,
    version: r.version,
  };
}

interface ItemRow {
  label: string;
  campaign_id: string;
  campaign: string;
  action: AdsRuleRunItem['action'];
  old_pence: string | null;
  new_pence: string | null;
  old_word: string | null;
  new_word: string | null;
  impressions: string | null;
  clicks: string | null;
  spend_pence: string | null;
  sales_pence: string | null;
  orders: string | null;
  units: string | null;
  capped: boolean;
  skipped: AdsRuleSkip | null;
  change_id: string | null;
  state: AdsChangeState | null;
  problem: AdsRuleRunItem['problem'];
}

const itemOf = (r: ItemRow): AdsRuleRunItem => ({
  label: r.label,
  campaign: { id: r.campaign_id, name: r.campaign },
  action: r.action,
  old: r.old_pence === null ? r.old_word : Number(r.old_pence),
  new: r.new_pence === null ? r.new_word : Number(r.new_pence),
  metrics:
    r.spend_pence === null || r.sales_pence === null
      ? null
      : adsMetrics({
          impressions: Number(r.impressions),
          clicks: Number(r.clicks),
          spend: BigInt(r.spend_pence),
          sales: BigInt(r.sales_pence),
          orders: Number(r.orders),
          units: Number(r.units),
        }),
  capped: r.capped,
  skipped: r.skipped,
  changeId: r.change_id,
  state: r.state,
  problem: r.problem,
});
