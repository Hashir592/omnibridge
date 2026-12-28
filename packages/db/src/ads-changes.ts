import { randomUUID } from 'node:crypto';
import {
  ADS_BULK_FROM,
  adsEditProblem,
  adsKeywordKey,
  adsMoreThanDouble,
  isAdsAddition,
  londonDate,
  londonInstant,
  type AdsEdit,
  type AdsEditKind,
  type AdsEditProblem,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { AdProduct, AdsMatchType, AdsState } from './ads-figures.ts';
import { AuditLog } from './audit.ts';
import { one, requireCompany, type PageSlice, type Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Edits at Amazon Ads (T-1902: AD-2, SAFE-1, SAFE-2, AUD-1, ADR-116 14). One row per edit in
 * app.ads_changes, sent up to 100 at once through the outbound path, each with a result of its own.
 * Migration 0114 says what a row's columns mean together.
 */

/** Edits of one write; Sponsored Brands takes 10. */
const PER_WRITE: Readonly<Record<AdProduct, number>> = {
  sponsored_products: 100,
  sponsored_brands: 10,
  sponsored_display: 100,
};

/** Puts a write on the outbound path, in the caller's transaction (OutboundQueue.enqueue). */
export type AdsEnqueue = (
  ctx: TenantContext,
  input: {
    channelAccountId: string;
    provider: 'amazon_ads';
    operation: 'amazon_ads.changes' | 'amazon_ads.campaign_create';
    urgent: boolean;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  },
) => Promise<{ id: string }>;

/** Why a rule makes an edit: a daily run, a budget by day of the week, or the usual one again. */
export type AdsRuleWhy = 'daily' | 'budget_days' | 'restore';
/** Who makes an edit: a person, or one version of a rule (AD-3). */
export type AdsEditor =
  { userId: string; ip?: string } | { ruleId: string; version: number; why: AdsRuleWhy };

export type AdsEditRefusal =
  | 'not_found'
  | 'edit_refused'
  | 'confirmation_required'
  | 'not_stopped'
  | 'ads_connected'
  | 'dry_run_needed'
  | 'too_many_rules'
  | 'rules_changed';

/** Nothing is saved and nothing is queued. */
export class AdsEditRefused extends Error {
  readonly code: AdsEditRefusal;

  constructor(code: AdsEditRefusal) {
    super(`Ads edit refused: ${code}`);
    this.name = 'AdsEditRefused';
    this.code = code;
  }
}

export interface AdsEditCheck {
  items: { label: string; problem: AdsEditProblem | null; moreThanDouble: boolean }[];
  confirm: ('bulk' | 'more_than_double')[];
  accounts: { id: string; displayName: string; companyId: string; paused: boolean }[];
  /** The daily budgets of the edited campaigns that are on after the edit. */
  dailyBudgetsAfter: bigint;
}

export type AdsChangeState = 'waiting' | 'sending' | 'done' | 'failed';
export type AdsChangeKind = AdsEditKind | 'campaign_create';

export interface AdsChange {
  id: string;
  batchId: string;
  profileId: string;
  companyId: string;
  kind: AdsChangeKind;
  label: string;
  campaign: { id: string; name: string } | null;
  old: number | string | null;
  new: number | string | null;
  state: AdsChangeState;
  problem: AdsEditProblem | null;
  by: { kind: 'user'; name: string } | { kind: 'rule'; ruleId: string; name: string };
  at: Date;
  doneAt: Date | null;
}

type Level = 'campaign' | 'ad_group' | 'target';
export const adsEditLevel = (kind: AdsEditKind): Level | 'addition' =>
  isAdsAddition(kind)
    ? 'addition'
    : kind === 'ad_group_bid'
      ? 'ad_group'
      : kind === 'campaign_state' || kind === 'campaign_budget'
        ? 'campaign'
        : 'target';

/** One edit still to be made, in Amazon's IDs. */
export interface AdsOpenChange {
  id: string;
  kind: AdsEditKind;
  /** Our own ID of the row it changes. */
  rowId: string;
  /** Amazon's: of the row, or of where an addition goes. */
  amazonId: string;
  /** An addition for the whole campaign. */
  atCampaign: boolean;
  old: { pence: number | null; word: string | null };
  new: { pence: number | null; word: string | null };
  text: string | null;
  /** It was sent, and Amazon's answer is not known. */
  sent: boolean;
  /** Its rule no longer wants it (AD-3). */
  over: boolean;
}

export interface AdsOpenWrite {
  profileId: string;
  amazonProfileId: string;
  adProduct: AdProduct;
  /** The profile may still be written to. */
  writable: boolean;
  changes: AdsOpenChange[];
}

export type AdsChangeResult =
  | { id: string; done: true; /** Of an addition. */ amazonId?: string }
  | { id: string; done: false; problem: AdsEditProblem };

/** The values Amazon has now, by our own ID of the row. */
export interface AdsSeen {
  level: Level;
  /** `ours`: another value than the one held is our own edit, not somebody else's. */
  rows: { id: string; state: AdsState; pence: number | null; ours: boolean }[];
}

interface PlaceRow {
  id: string;
  level: Level;
  label: string;
  profile_id: string;
  company_id: string;
  channel_account_id: string | null;
  campaign_id: string;
  ad_group_id: string | null;
  target_id: string | null;
  product: AdProduct;
  targeting: 'auto' | 'manual' | null;
  campaign_state: AdsState;
  budget_period: 'daily' | 'lifetime' | null;
  budget: string | null;
  state: AdsState;
  bid: string | null;
  group_bid: string | null;
  negative: boolean;
  archived: boolean;
  writable: boolean;
  display_name: string | null;
  paused: boolean;
}

const penceOf = (value: string | null) => (value === null ? null : Number(value));

/** A profile that may be written to: Amazon's, picked, connected, and with the right to edit. */
export const WRITABLE = sql`(p.source = 'amazon' AND p.picked AND p.can_edit AND EXISTS (
  SELECT 1 FROM app.ads_accounts x
   WHERE x.workspace_id = p.workspace_id AND x.channel_account_id = p.channel_account_id
     AND x.deletion_started_at IS NULL))`;

/**
 * PLAT-2: whether the workspace has the module. One that is not active, suspended or archived, has
 * none (ADR-122 2). Without it no rule runs, none of its edits go, and the usual budgets go back; it
 * all goes on by itself once the workspace is active again.
 */
export const ADS_MODULE_ON = (ctx: TenantContext) => sql`EXISTS (
  SELECT 1 FROM app.workspaces w
   WHERE w.id = ${ctx.workspaceId}::uuid AND w.status = 'active'
     AND (w.modules ->> 'advertising')::boolean)`;

/** What a change is about: the row itself, or where an addition goes. */
export const ADS_CHANGE_ITEM = (alias: string) =>
  sql`coalesce(${sql.ref(`${alias}.target_id`)}, ${sql.ref(`${alias}.ad_group_id`)},
               ${sql.ref(`${alias}.campaign_id`)})`;
export const ADS_CHANGE_OPEN = (alias: string) =>
  sql`(${sql.ref(`${alias}.done_at`)} IS NULL AND ${sql.ref(`${alias}.problem`)} IS NULL)`;

export class AdsChangeRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #enqueue: AdsEnqueue | undefined;
  readonly #now: () => Date;

  /** Without `enqueue` it cannot send: the worker's side only reads and settles. */
  constructor(db: Kysely<MainDb>, options: { enqueue?: AdsEnqueue; now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#enqueue = options.enqueue;
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Asked for (AD-2) ------------------------------------------------------------------------

  preview(ctx: TenantContext, edits: readonly AdsEdit[]): Promise<AdsEditCheck> {
    return withTenantTransaction(this.#db, ctx, async (trx) => (await check(trx, ctx, edits)).seen);
  }

  /** Queues them all, or none. */
  send(
    ctx: TenantContext,
    by: AdsEditor,
    edits: readonly AdsEdit[],
    { confirmed }: { confirmed: boolean },
  ): Promise<{ batchId: string; queued: number; /** In the order of the edits. */ ids: string[] }> {
    const enqueue = this.#enqueue;
    if (enqueue === undefined) throw new Error('This repository cannot send Ads edits');
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      // The profile first, as every job does: a second click then finds the first one's edits.
      const about = await readPlaces(trx, own, edits);
      const profiles = [...new Set([...about.values()].map((p) => p.profile_id))].sort();
      await sql`
        SELECT 1 FROM app.ads_profiles
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ANY (${profiles}::uuid[])
         ORDER BY id FOR UPDATE`.execute(trx);
      const { seen, places } = await check(trx, own, edits);
      if (seen.items.some((i) => i.problem !== null)) throw new AdsEditRefused('edit_refused');
      if (seen.confirm.length > 0 && !confirmed) throw new AdsEditRefused('confirmation_required');

      const at = this.#now();
      const batchId = randomUUID();
      const ids = edits.map(() => randomUUID());
      const writes = new Map<string, { edit: AdsEdit; place: PlaceRow; position: number }[]>();
      edits.forEach((edit, position) => {
        const place = one([places[position]]);
        // One write is one kind of row, of one ad product, of one profile. Keywords and negatives go
        // apart: the worker looks for one of the two at Amazon.
        const what = isAdsAddition(edit.kind) ? edit.kind : adsEditLevel(edit.kind);
        const key = [place.profile_id, what, place.product].join(' ');
        writes.set(key, [...(writes.get(key) ?? []), { edit, place, position }]);
      });
      let n = 0;
      for (const items of writes.values()) {
        const { place: first } = one(items);
        const size = PER_WRITE[first.product];
        const { channel_account_id: channelAccountId } = first;
        if (channelAccountId === null) throw new Error('An Amazon profile has its account');
        for (let i = 0; i < items.length; i += size) {
          const part = items.slice(i, i + size);
          const write = await enqueue(own, {
            channelAccountId,
            provider: 'amazon_ads',
            operation: 'amazon_ads.changes',
            urgent: false,
            idempotencyKey: `ads.changes:${batchId}:${String(n)}`,
            payload: { batch_id: batchId },
          });
          n += 1;
          await insertChanges(
            trx,
            part.map(({ edit, place, position }) => ({
              workspace_id: own.workspaceId,
              id: one([ids[position]]),
              company_id: place.company_id,
              profile_id: place.profile_id,
              batch_id: batchId,
              position,
              kind: edit.kind,
              campaign_id: place.campaign_id,
              ad_group_id: place.ad_group_id,
              target_id: place.target_id,
              label: labelOf(edit, place),
              old_pence: valueNow(edit.kind, place).pence,
              new_pence: edit.to.pence,
              old_word: valueNow(edit.kind, place).word,
              new_word: edit.to.word,
              text: edit.text,
              ...editorColumns(by),
              write_id: write.id,
              created_at: at,
            })),
          );
        }
      }
      for (const [position, edit] of edits.entries()) {
        const place = one([places[position]]);
        await this.audit(own, by, edit.id, valuesOf(edit, valueNow(edit.kind, place)), {
          kind: edit.kind,
          campaign_id: place.campaign_id,
          ...valuesOf(edit, edit.to),
        });
      }
      return { batchId, queued: edits.length, ids };
    });
  }

  /** AUD-1: a person's edit with their address; a rule's as the system's. */
  async audit(
    ctx: TenantContext,
    by: AdsEditor,
    entityId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    await this.#audit.record(ctx, {
      action: 'ads.changed',
      ...('userId' in by
        ? {
            actor: { kind: 'user' as const, userId: by.userId },
            ...(by.ip === undefined ? {} : { ip: by.ip }),
          }
        : { actor: { kind: 'system' as const } }),
      entityId,
      before,
      after: 'userId' in by ? after : { ...after, rule_id: by.ruleId },
    });
  }

  /** Newest first. */
  list(
    ctx: TenantContext,
    asked: {
      companyId?: string;
      profileId?: string;
      campaignId?: string;
      batchId?: string;
      ruleId?: string;
      state?: AdsChangeState;
      page: PageSlice;
    },
  ): Promise<{ items: AdsChange[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, asked.companyId);
      const is = (column: string, id: string | undefined) =>
        id === undefined ? sql`true` : sql`${sql.ref(column)} = ${id}::uuid`;
      const from = sql`
        FROM app.ads_changes h
        JOIN app.outbound_writes w ON w.workspace_id = h.workspace_id AND w.id = h.write_id
        WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND ${is('h.company_id', asked.companyId)}
          AND ${is('h.profile_id', asked.profileId)} AND ${is('h.campaign_id', asked.campaignId)}
          AND ${is('h.batch_id', asked.batchId)} AND ${is('h.rule_id', asked.ruleId)}
          AND ${asked.state === undefined ? sql`true` : sql`${STATE} = ${asked.state}`}`;
      const { rows } = await sql<ChangeRow>`
        SELECT x.*, c.name AS campaign, u.name AS user_name, r.name AS rule_name
          FROM (SELECT h.*, ${STATE} AS state ${from}
                 ORDER BY h.created_at DESC, h.position, h.id
                 LIMIT ${asked.page.limit} OFFSET ${asked.page.offset}) x
          LEFT JOIN app.ads_campaigns c ON c.workspace_id = x.workspace_id
            AND c.profile_id = x.profile_id AND c.id = x.campaign_id
          LEFT JOIN app.users u ON u.id = x.user_id
          LEFT JOIN app.ads_rules r ON r.workspace_id = x.workspace_id AND r.id = x.rule_id
         ORDER BY x.created_at DESC, x.position, x.id`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n ${from}`.execute(trx);
      return { items: rows.map(changeOf), total: Number(one(count).n) };
    });
  }

  // ---- Sent (the worker) -----------------------------------------------------------------------

  /**
   * What of a write is still to be made; undefined when nothing is. A rule's edit that the rule no
   * longer wants is not made any more. One that was sent without an answer is `over`: Amazon may have
   * done it, so it is looked for, and never sent again.
   */
  open(ctx: TenantContext, writeId: string): Promise<AdsOpenWrite | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const at = this.#now();
      const over = ruleEditOver(ctx, at);
      await withdrawRuleEdits(trx, ctx, sql`h.write_id = ${writeId}::uuid AND ${over}`);
      const { rows } = await sql<{
        id: string;
        kind: AdsEditKind;
        row_id: string;
        amazon_id: string;
        at_campaign: boolean;
        old_pence: string | null;
        new_pence: string | null;
        old_word: string | null;
        new_word: string | null;
        text: string | null;
        sent: boolean;
        over: boolean;
        profile_id: string;
        amazon_profile_id: string;
        ad_product: AdProduct;
        writable: boolean;
      }>`
        SELECT h.id, h.kind, ${ADS_CHANGE_ITEM('h')} AS row_id,
               coalesce(t.amazon_target_id, g.amazon_ad_group_id, c.amazon_campaign_id) AS amazon_id,
               h.ad_group_id IS NULL AS at_campaign, h.old_pence, h.new_pence, h.old_word,
               h.new_word, h.text, h.sent_at IS NOT NULL AS sent, ${over} AS over,
               h.profile_id, p.amazon_profile_id, c.ad_product, ${WRITABLE} AS writable
          FROM app.ads_changes h
          JOIN app.ads_profiles p ON p.workspace_id = h.workspace_id AND p.id = h.profile_id
          JOIN app.ads_campaigns c ON c.workspace_id = h.workspace_id
            AND c.profile_id = h.profile_id AND c.id = h.campaign_id
          LEFT JOIN app.ads_ad_groups g ON g.workspace_id = h.workspace_id
            AND g.profile_id = h.profile_id AND g.id = h.ad_group_id
          LEFT JOIN app.ads_targets t ON t.workspace_id = h.workspace_id
            AND t.profile_id = h.profile_id AND t.id = h.target_id
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.write_id = ${writeId}::uuid
           AND ${ADS_CHANGE_OPEN('h')}
         ORDER BY h.position`.execute(trx);
      const [first] = rows;
      if (first === undefined) return undefined;
      return {
        profileId: first.profile_id,
        amazonProfileId: first.amazon_profile_id,
        adProduct: first.ad_product,
        writable: first.writable,
        changes: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          rowId: r.row_id,
          amazonId: r.amazon_id,
          atCampaign: r.at_campaign,
          old: { pence: penceOf(r.old_pence), word: r.old_word },
          new: { pence: penceOf(r.new_pence), word: r.new_word },
          text: r.text,
          sent: r.sent,
          over: r.over,
        })),
      };
    });
  }

  /**
   * `at`: just before the send. Null: Amazon said that it did not do them. False: one of them was
   * withdrawn meanwhile, or its rule no longer wants it, and none is marked.
   */
  markSent(ctx: TenantContext, ids: readonly string[], at: Date | null): Promise<boolean> {
    if (ids.length === 0) return Promise.resolve(true);
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ over: boolean }>`
        SELECT ${ruleEditOver(ctx, this.#now())} AS over FROM app.ads_changes h
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = ANY (${[...ids]}::uuid[])
           AND ${ADS_CHANGE_OPEN('h')} FOR UPDATE`.execute(trx);
      if (at !== null && (rows.length < ids.length || rows.some((r) => r.over))) return false;
      await sql`UPDATE app.ads_changes h SET sent_at = ${at}
           WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = ANY (${[...ids]}::uuid[])
             AND ${ADS_CHANGE_OPEN('h')}`.execute(trx);
      return true;
    });
  }

  /** Stores results, and the values Amazon has now, so the screens show them at once. */
  async settle(
    ctx: TenantContext,
    profileId: string,
    results: readonly AdsChangeResult[],
    seen?: AdsSeen,
  ): Promise<void> {
    const at = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`
        SELECT 1 FROM app.ads_profiles
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${profileId}::uuid
           FOR UPDATE`.execute(trx);
      if (seen !== undefined && seen.rows.length > 0) await storeSeen(trx, ctx, seen, at);
      const added = results.flatMap((r) =>
        r.done && r.amazonId !== undefined ? [{ id: r.id, amazon_id: r.amazonId }] : [],
      );
      if (added.length > 0) await storeAdded(trx, ctx, added, at);
      const rows = results.map((r) => ({ id: r.id, problem: r.done ? null : r.problem }));
      await sql`
        UPDATE app.ads_changes h
           SET done_at = CASE WHEN r.problem IS NULL THEN ${at}::timestamptz END, problem = r.problem
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r (id uuid, problem text)
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = r.id
           AND ${ADS_CHANGE_OPEN('h')}`.execute(trx);
    });
  }

  /** A write that was given up: what is open in it has failed, and why. Safe to run again. */
  async writeFailed(ctx: TenantContext, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        UPDATE app.ads_changes h
           SET problem = CASE
                 WHEN h.sent_at IS NOT NULL OR EXISTS (
                   SELECT 1 FROM app.ads_draft_parts d
                    WHERE d.workspace_id = h.workspace_id AND d.draft_id = h.id
                      AND d.sent_at IS NOT NULL AND d.amazon_id IS NULL) THEN 'not_confirmed'
                 WHEN w.last_error_code IN ('provider.disconnected', 'provider.auth_failed')
                   THEN 'read_only'
                 WHEN w.last_error_code = 'provider.rejected' THEN 'refused_by_amazon'
                 ELSE 'not_confirmed' END
          FROM app.outbound_writes w
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.write_id = ${writeId}::uuid
           AND ${ADS_CHANGE_OPEN('h')} AND w.workspace_id = h.workspace_id AND w.id = h.write_id
           AND w.state = 'failed'`.execute(trx),
    );
  }
}

// ---- Checking --------------------------------------------------------------------------------------

/** A rule's daily edit is sent within a day of its run, or not at all. */
const RULE_EDIT_MS = 24 * 3_600_000;

/**
 * AD-3: whether the change `h` is a rule's and the rule no longer wants it: it is off, changed or
 * deleted, the workspace has lost the module, or it waited past its time (behind a switch, for
 * example), so its figures are old or its weekday is over. The usual budget always goes on.
 */
const ruleEditOver = (ctx: TenantContext, at: Date) =>
  sql`(coalesce(h.rule_why, '') IN ('daily', 'budget_days') AND (NOT ${ADS_MODULE_ON(ctx)}
    OR h.created_at < CASE h.rule_why
      WHEN 'budget_days' THEN ${londonInstant(londonDate(at), '00:00')}::timestamptz
      ELSE ${new Date(at.getTime() - RULE_EDIT_MS)}::timestamptz END
    OR NOT EXISTS (
      SELECT 1 FROM app.ads_rules r
       WHERE r.workspace_id = h.workspace_id AND r.id = h.rule_id AND r.is_on
         AND r.version = h.rule_version)))`;

/** Takes back what a rule asked for and is not sent; the usual budget always goes on (AD-3). */
export const withdrawRuleEdits = (trx: Trx, ctx: TenantContext, which: RawBuilder<unknown>) =>
  sql`
    UPDATE app.ads_changes h SET problem = 'rule_stopped'
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.rule_why IN ('daily', 'budget_days')
       AND h.sent_at IS NULL AND ${ADS_CHANGE_OPEN('h')} AND ${which}`.execute(trx);

const valueNow = (kind: AdsEditKind, p: PlaceRow): AdsEdit['to'] => {
  switch (kind) {
    case 'campaign_state':
      return { pence: null, word: p.campaign_state };
    case 'campaign_budget':
      return { pence: penceOf(p.budget), word: null };
    case 'ad_group_bid':
    case 'target_bid':
      return { pence: penceOf(p.bid), word: null };
    case 'target_state':
      return { pence: null, word: p.state };
    default:
      return { pence: null, word: null };
  }
};

const labelOf = (edit: AdsEdit, place: PlaceRow | undefined) =>
  Array.from(edit.text ?? place?.label ?? 'Not found')
    .slice(0, 500)
    .join('');

/** For the audit log: an edit's values by name. */
function valuesOf(edit: AdsEdit, { pence, word }: AdsEdit['to']): Record<string, unknown> {
  return {
    ...(pence === null
      ? {}
      : edit.kind === 'campaign_budget'
        ? { budget_pence: pence }
        : { bid_pence: pence }),
    ...(word === null ? {} : isAdsAddition(edit.kind) ? { match_type: word } : { state: word }),
  };
}

export const editorColumns = (by: AdsEditor) =>
  'userId' in by
    ? { user_id: by.userId, rule_id: null, rule_version: null, rule_why: null }
    : { user_id: null, rule_id: by.ruleId, rule_version: by.version, rule_why: by.why };

export async function insertChanges(trx: Trx, rows: readonly Record<string, unknown>[]) {
  await sql`
    INSERT INTO app.ads_changes
    SELECT x.* FROM jsonb_populate_recordset(NULL::app.ads_changes,
                                             ${JSON.stringify(rows)}::jsonb) x`.execute(trx);
}

/** The row each edit is about, by ID. One the user may not see is not there. */
async function readPlaces(
  trx: Trx,
  ctx: TenantContext,
  edits: readonly AdsEdit[],
): Promise<Map<string, PlaceRow>> {
  const ids = [...new Set(edits.map((e) => e.id))];
  const mine = (alias: string) =>
    sql`${sql.ref(`${alias}.workspace_id`)} = ${ctx.workspaceId}::uuid
        AND ${sql.ref(`${alias}.id`)} = ANY (${ids}::uuid[])`;
  const { rows } = await sql<PlaceRow>`
    SELECT r.id, r.level, r.label, r.profile_id, p.company_id, p.channel_account_id, r.campaign_id,
           r.ad_group_id, r.target_id, c.ad_product AS product, c.targeting,
           c.state AS campaign_state, c.budget_period, c.budget_pence::text AS budget, r.state,
           r.bid::text AS bid, r.group_bid::text AS group_bid, r.negative,
           'archived' IN (r.state, c.state, r.group_state) AS archived, ${WRITABLE} AS writable,
           a.display_name, a.paused_at IS NOT NULL AS paused
      FROM (SELECT 'campaign' AS level, c.workspace_id, c.id, c.name AS label, c.profile_id,
                   c.id AS campaign_id, NULL::uuid AS ad_group_id, NULL::uuid AS target_id, c.state,
                   NULL::bigint AS bid, NULL::bigint AS group_bid, false AS negative,
                   c.state AS group_state
              FROM app.ads_campaigns c WHERE ${mine('c')}
            UNION ALL
            SELECT 'ad_group', g.workspace_id, g.id, g.name, g.profile_id, g.campaign_id, g.id, NULL,
                   g.state, g.default_bid_pence, g.default_bid_pence, false, g.state
              FROM app.ads_ad_groups g WHERE ${mine('g')}
            UNION ALL
            SELECT 'target', t.workspace_id, t.id, t.text, t.profile_id, t.campaign_id,
                   t.ad_group_id, t.id, t.state, t.bid_pence, g.default_bid_pence, t.negative,
                   coalesce(g.state, 'enabled')
              FROM app.ads_targets t
              LEFT JOIN app.ads_ad_groups g ON g.workspace_id = t.workspace_id
                AND g.profile_id = t.profile_id AND g.id = t.ad_group_id
             WHERE ${mine('t')}) r
      JOIN app.ads_campaigns c ON c.workspace_id = r.workspace_id AND c.profile_id = r.profile_id
        AND c.id = r.campaign_id
      JOIN app.ads_profiles p ON p.workspace_id = r.workspace_id AND p.id = r.profile_id
      LEFT JOIN app.channel_accounts a ON a.workspace_id = p.workspace_id
        AND a.id = p.channel_account_id`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

const LEVELS: Readonly<Record<AdsEditKind, readonly Level[]>> = {
  campaign_state: ['campaign'],
  campaign_budget: ['campaign'],
  ad_group_bid: ['ad_group'],
  target_state: ['target'],
  target_bid: ['target'],
  keyword_add: ['ad_group'],
  negative_add: ['campaign', 'ad_group'],
};

const additionKey = (kind: string, place: string, match: string | null, text: string) =>
  [kind, place, match, adsKeywordKey(text)].join(' ');

/** Additions that are there or on their way, and values on their way, as keys of an edit. */
async function readTaken(
  trx: Trx,
  ctx: TenantContext,
  edits: readonly AdsEdit[],
): Promise<Set<string>> {
  const ids = [...new Set(edits.map((e) => e.id))];
  const texts = [...new Set(edits.flatMap((e) => (e.text === null ? [] : adsKeywordKey(e.text))))];
  const { rows: held } = await sql<{
    place: string;
    negative: boolean;
    match_type: AdsMatchType;
    text: string;
  }>`
    SELECT coalesce(ad_group_id, campaign_id) AS place, negative, match_type, text
      FROM app.ads_targets
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND state <> 'archived'
       AND match_type IS NOT NULL AND coalesce(ad_group_id, campaign_id) = ANY (${ids}::uuid[])
       AND lower(regexp_replace(btrim(text), '\\s+', ' ', 'g')) = ANY (${texts}::text[])`.execute(
    trx,
  );
  const { rows: waiting } = await sql<{
    kind: AdsEditKind;
    item: string;
    new_pence: string | null;
    new_word: string | null;
    text: string | null;
  }>`
    SELECT h.kind, ${ADS_CHANGE_ITEM('h')} AS item, h.new_pence, h.new_word, h.text FROM app.ads_changes h
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND ${ADS_CHANGE_OPEN('h')}
       AND ${ADS_CHANGE_ITEM('h')} = ANY (${ids}::uuid[])`.execute(trx);
  return new Set([
    ...held.map((t) =>
      additionKey(t.negative ? 'negative_add' : 'keyword_add', t.place, t.match_type, t.text),
    ),
    ...waiting.map((w) =>
      w.text === null
        ? valueKey(w.kind, w.item, { pence: penceOf(w.new_pence), word: w.new_word })
        : additionKey(w.kind, w.item, w.new_word, w.text),
    ),
  ]);
}

const valueKey = (kind: string, id: string, to: AdsEdit['to']) =>
  [kind, id, to.pence, to.word].join(' ');
const keyOf = (e: AdsEdit) =>
  e.text === null ? valueKey(e.kind, e.id, e.to) : additionKey(e.kind, e.id, e.to.word, e.text);

async function check(
  trx: Trx,
  ctx: TenantContext,
  edits: readonly AdsEdit[],
): Promise<{ seen: AdsEditCheck; places: (PlaceRow | undefined)[] }> {
  const found = await readPlaces(trx, ctx, edits);
  // One that is gone is a problem of its own; when none is there for this user, there is no answer.
  if (found.size === 0) throw new AdsEditRefused('not_found');
  const taken = await readTaken(trx, ctx, edits);
  const places = edits.map((e) => {
    const place = found.get(e.id);
    return place !== undefined && LEVELS[e.kind].includes(place.level) ? place : undefined;
  });
  /** The same row and kind of edit twice in one request: which of them counts is not known. */
  const once = new Set<string>();
  const items = edits.map((edit, i): AdsEditCheck['items'][number] => {
    const place = places[i];
    const now = place && valueNow(edit.kind, place);
    const again = edit.text === null ? `${edit.kind} ${edit.id}` : keyOf(edit);
    const twice = once.has(again);
    once.add(again);
    const problem =
      adsEditProblem(
        edit,
        place && {
          product: place.product,
          targeting: place.targeting,
          writable: place.writable,
          archived: place.archived,
          negative: place.negative,
          budgetPeriod: place.budget_period,
          now: now ?? { pence: null, word: null },
        },
      ) ?? (twice || taken.has(keyOf(edit)) ? 'already_there' : null);
    // A keyword that is added has no bid yet, so there is nothing to double.
    const before =
      now === undefined || isAdsAddition(edit.kind)
        ? null
        : (now.pence ?? (edit.kind === 'target_bid' ? penceOf(place?.group_bid ?? null) : null));
    return {
      label: labelOf(edit, place),
      problem,
      moreThanDouble: adsMoreThanDouble(before, edit.to.pence),
    };
  });
  const accounts = new Map(
    places.flatMap((p) =>
      p === undefined || p.channel_account_id === null
        ? []
        : [
            [
              p.channel_account_id,
              {
                id: p.channel_account_id,
                displayName: p.display_name ?? '',
                companyId: p.company_id,
                paused: p.paused,
              },
            ] as const,
          ],
    ),
  );
  return {
    places,
    seen: {
      items,
      confirm: [
        ...(edits.length >= ADS_BULK_FROM ? (['bulk'] as const) : []),
        ...(items.some((i) => i.moreThanDouble) ? (['more_than_double'] as const) : []),
      ],
      accounts: [...accounts.values()].sort((a, b) => a.displayName.localeCompare(b.displayName)),
      dailyBudgetsAfter: budgetsAfter(edits, places),
    },
  };
}

function budgetsAfter(
  edits: readonly AdsEdit[],
  places: readonly (PlaceRow | undefined)[],
): bigint {
  const after = new Map<string, { on: boolean; pence: number }>();
  edits.forEach((edit, i) => {
    const place = places[i];
    if (place === undefined || adsEditLevel(edit.kind) !== 'campaign') return;
    if (place.budget_period !== 'daily') return;
    const now = after.get(place.id) ?? {
      on: place.campaign_state === 'enabled',
      pence: Number(place.budget),
    };
    after.set(place.id, {
      on: edit.kind === 'campaign_state' ? edit.to.word === 'enabled' : now.on,
      pence: edit.kind === 'campaign_budget' ? (edit.to.pence ?? now.pence) : now.pence,
    });
  });
  return [...after.values()].reduce((sum, c) => sum + (c.on ? BigInt(c.pence) : 0n), 0n);
}

// ---- Rows ------------------------------------------------------------------------------------------

/** `h` with its write `w`. */
const STATE: RawBuilder<AdsChangeState> = sql`CASE
  WHEN h.done_at IS NOT NULL THEN 'done' WHEN h.problem IS NOT NULL THEN 'failed'
  WHEN w.state = 'sending' THEN 'sending' ELSE 'waiting' END`;

interface ChangeRow {
  id: string;
  batch_id: string;
  profile_id: string;
  company_id: string;
  kind: AdsChangeKind;
  label: string;
  campaign_id: string | null;
  campaign: string | null;
  old_pence: string | null;
  new_pence: string | null;
  old_word: string | null;
  new_word: string | null;
  state: AdsChangeState;
  problem: AdsEditProblem | null;
  rule_id: string | null;
  user_name: string | null;
  rule_name: string | null;
  created_at: Date;
  done_at: Date | null;
}

const changeOf = (r: ChangeRow): AdsChange => ({
  id: r.id,
  batchId: r.batch_id,
  profileId: r.profile_id,
  companyId: r.company_id,
  kind: r.kind,
  label: r.label,
  campaign:
    r.campaign_id === null || r.campaign === null ? null : { id: r.campaign_id, name: r.campaign },
  old: penceOf(r.old_pence) ?? r.old_word,
  new: penceOf(r.new_pence) ?? r.new_word,
  state: r.state,
  problem: r.problem,
  by:
    r.rule_id === null
      ? { kind: 'user', name: r.user_name ?? '' }
      : { kind: 'rule', ruleId: r.rule_id, name: r.rule_name ?? '' },
  at: r.created_at,
  doneAt: r.done_at,
});

/** AD-2: how many edits of each row wait, and whether its newest one failed. */
export async function readWaiting(
  trx: Trx,
  ctx: TenantContext,
  ids: readonly string[],
): Promise<Map<string, { waitingChanges: number; lastChangeFailed: boolean }>> {
  const { rows } = await sql<{ item: string; waiting: string; failed: boolean }>`
    SELECT ${ADS_CHANGE_ITEM('h')} AS item, count(*) FILTER (WHERE ${ADS_CHANGE_OPEN('h')})::text AS waiting,
           (array_agg(h.problem IS NOT NULL ORDER BY h.created_at DESC, h.position DESC))[1] AS failed
      FROM app.ads_changes h
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND ${ADS_CHANGE_ITEM('h')} = ANY (${[...ids]}::uuid[])
       AND h.kind IN ('campaign_state', 'campaign_budget', 'ad_group_bid', 'target_state',
                      'target_bid')
     GROUP BY 1`.execute(trx);
  return new Map(
    rows.map((r) => [r.item, { waitingChanges: Number(r.waiting), lastChangeFailed: r.failed }]),
  );
}

/** A target without a bid uses its ad group's. A budget or default bid that is not told stays as it is. */
const SEEN: Readonly<Record<Level, { table: string; pence: string; mayBeNone?: true }>> = {
  campaign: { table: 'app.ads_campaigns', pence: 'budget_pence' },
  ad_group: { table: 'app.ads_ad_groups', pence: 'default_bid_pence' },
  target: { table: 'app.ads_targets', pence: 'bid_pence', mayBeNone: true },
};

async function storeSeen(trx: Trx, ctx: TenantContext, seen: AdsSeen, at: Date): Promise<void> {
  const { table, pence, mayBeNone } = SEEN[seen.level];
  const value = mayBeNone ? sql`s.pence` : sql`coalesce(s.pence, ${sql.ref(`t.${pence}`)})`;
  await sql`
    UPDATE ${sql.table(table)} t
       SET state = s.state, ${sql.id(pence)} = ${value}, read_at = ${at},
           changed_outside_at = CASE
             WHEN NOT s.ours AND (t.state <> s.state
                                  OR ${sql.ref(`t.${pence}`)} IS DISTINCT FROM ${value}) THEN ${at}
             ELSE t.changed_outside_at END
      FROM jsonb_to_recordset(${JSON.stringify(seen.rows)}::jsonb)
           AS s (id uuid, state text, pence bigint, ours boolean)
     WHERE t.workspace_id = ${ctx.workspaceId}::uuid AND t.id = s.id`.execute(trx);
}

/** An addition is one of the profile's targets from now on; the daily read finds it by its ID. */
async function storeAdded(
  trx: Trx,
  ctx: TenantContext,
  added: readonly { id: string; amazon_id: string }[],
  at: Date,
): Promise<void> {
  const rows = added.map((a) => ({ ...a, target_id: randomUUID() }));
  await sql`
    WITH a AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
               AS x (id uuid, amazon_id text, target_id uuid)
    ), made AS (
      INSERT INTO app.ads_targets AS t (workspace_id, id, company_id, profile_id, campaign_id,
        ad_group_id, amazon_target_id, negative, kind, text, match_type, state, bid_pence, read_at)
      SELECT h.workspace_id, a.target_id, h.company_id, h.profile_id, h.campaign_id, h.ad_group_id,
             a.amazon_id, h.kind = 'negative_add', 'keyword', h.text, h.new_word, 'enabled',
             h.new_pence, ${at}
        FROM a JOIN app.ads_changes h ON h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = a.id
      ON CONFLICT (workspace_id, profile_id, amazon_target_id) DO UPDATE SET read_at = ${at}
      RETURNING t.id, t.amazon_target_id
    )
    UPDATE app.ads_changes h SET target_id = made.id
      FROM a JOIN made ON made.amazon_target_id = a.amazon_id
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = a.id`.execute(trx);
}
