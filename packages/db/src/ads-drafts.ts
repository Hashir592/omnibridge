import { randomUUID } from 'node:crypto';
import { adsKeywordKey, type AdsEditProblem, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  AdsEditRefused,
  editorColumns,
  insertChanges,
  WRITABLE,
  type AdsChangeRepository,
  type AdsEnqueue,
} from './ads-changes.ts';
import type { AdsMatchType } from './ads-figures.ts';
import { one, requireCompany, startsWith, type PageSlice, type Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * New Sponsored Products campaigns (T-1902: AD-2, ADR-116 14). A draft is one app.ads_changes row of
 * the same ID, which holds its result, with its values and its parts. The worker makes the parts one
 * kind after the other in a paused campaign, so a draft that stops half way spends nothing.
 */

export const DRAFT_STEPS = ['campaign', 'ad_group', 'product', 'keyword', 'negative'] as const;
export type AdsPartKind = (typeof DRAFT_STEPS)[number];
export type AdsDraftStep =
  'campaign' | 'ad_group' | 'products' | 'keywords' | 'negatives' | 'switch_on';

export interface AdsNewCampaignInput {
  profileId: string;
  name: string;
  targeting: 'auto' | 'manual';
  dailyBudgetPence: number;
  startDate: string;
  bidStrategy: 'down_only' | 'up_and_down' | 'fixed';
  adGroupName: string;
  defaultBidPence: number;
  listingIds: readonly string[];
  keywords: readonly { text: string; matchType: AdsMatchType; bidPence: number | null }[];
  negatives: readonly { text: string; matchType: 'exact' | 'phrase' }[];
  switchOn: boolean;
}

export interface AdsDraft {
  id: string;
  profileId: string;
  name: string;
  targeting: 'auto' | 'manual';
  state: 'making' | 'done' | 'stopped';
  step: AdsDraftStep;
  problem: AdsEditProblem | null;
  switchedOn: boolean;
  campaignId: string | null;
  createdAt: Date;
}

export interface AdsDraftPart {
  kind: AdsPartKind;
  position: number;
  /** A name, a SKU or a keyword. */
  text: string;
  matchType: AdsMatchType | null;
  bidPence: number | null;
  /** Sent, and Amazon's answer is not known unless there is an ID. */
  sent: boolean;
  amazonId: string | null;
}

/** A draft the worker goes on with. */
export interface AdsOpenDraft {
  id: string;
  profileId: string;
  amazonProfileId: string;
  writable: boolean;
  name: string;
  targeting: 'auto' | 'manual';
  dailyBudgetPence: number;
  startDate: string;
  bidStrategy: AdsNewCampaignInput['bidStrategy'];
  defaultBidPence: number;
  switchOn: boolean;
  parts: AdsDraftPart[];
}

export interface AdsListing {
  id: string;
  sellerSku: string;
  asin: string | null;
  title: string | null;
}

/** The live Amazon listings of a profile's seller account (`p`), as `l`. */
const LISTINGS = sql`app.listings l JOIN app.ads_profiles p ON p.workspace_id = l.workspace_id
  AND p.amazon_account_id = l.channel_account_id AND l.provider = 'amazon' AND l.ended_at IS NULL`;

export class AdsDraftRepository {
  readonly #db: Kysely<MainDb>;
  readonly #changes: Pick<AdsChangeRepository, 'audit'>;
  readonly #enqueue: AdsEnqueue | undefined;
  readonly #now: () => Date;

  constructor(
    db: Kysely<MainDb>,
    options: {
      changes: Pick<AdsChangeRepository, 'audit'>;
      enqueue?: AdsEnqueue;
      now?: () => Date;
    },
  ) {
    this.#db = db;
    this.#changes = options.changes;
    this.#enqueue = options.enqueue;
    this.#now = options.now ?? (() => new Date());
  }

  /** What a new campaign of this profile can advertise, by title. */
  listings(
    ctx: TenantContext,
    asked: { profileId: string; q?: string; page: PageSlice },
  ): Promise<{ items: AdsListing[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: profile } = await sql`
        SELECT 1 FROM app.ads_profiles
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${asked.profileId}::uuid`.execute(
        trx,
      );
      if (profile.length === 0) throw new AdsEditRefused('not_found');
      const typed = asked.q === undefined ? null : `%${startsWith(asked.q)}`;
      const from = sql`
        FROM ${LISTINGS}
       WHERE l.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${asked.profileId}::uuid
         AND (${typed}::text IS NULL OR l.external_sku ILIKE ${typed} OR l.title ILIKE ${typed}
              OR l.external_id ILIKE ${typed})`;
      const { rows } = await sql<{ id: string; sku: string; asin: string; title: string | null }>`
        SELECT l.id, l.external_sku AS sku, l.external_id AS asin, l.title ${from}
         ORDER BY lower(coalesce(l.title, l.external_sku)), l.id
         LIMIT ${asked.page.limit} OFFSET ${asked.page.offset}`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n ${from}`.execute(trx);
      return {
        items: rows.map((r) => ({
          id: r.id,
          sellerSku: r.sku,
          asin: /^[A-Z0-9]{10}$/.test(r.asin) ? r.asin : null,
          title: r.title,
        })),
        total: Number(one(count).n),
      };
    });
  }

  /** Refused when the profile is read-only, or a listing is not a live one of its seller account. */
  create(
    ctx: TenantContext,
    by: { userId: string; ip?: string },
    input: AdsNewCampaignInput,
  ): Promise<AdsDraft> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const profile = await writableProfile(trx, own, input.profileId);
      const { rows: listed } = await sql<{ id: string; sku: string }>`
        SELECT l.id, l.external_sku AS sku FROM ${LISTINGS}
         WHERE l.workspace_id = ${own.workspaceId}::uuid AND p.id = ${input.profileId}::uuid
           AND l.id = ANY (${[...input.listingIds]}::uuid[])`.execute(trx);
      if (listed.length !== new Set(input.listingIds).size) {
        throw new AdsEditRefused('edit_refused');
      }
      const id = randomUUID();
      const at = this.#now();
      // Its own reference: by this name, and by no other, it is found again after a lost answer.
      const name = `${input.name.trim()} (OB-${id.slice(0, 8)})`;
      const writeId = await this.#queue(own, profile.channelAccountId, id, id, false);
      await insertChanges(trx, [
        {
          workspace_id: own.workspaceId,
          id,
          company_id: profile.companyId,
          profile_id: input.profileId,
          batch_id: id,
          position: 0,
          kind: 'campaign_create',
          label: name,
          new_pence: input.dailyBudgetPence,
          ...editorColumns(by),
          write_id: writeId,
          created_at: at,
        },
      ]);
      await sql`
        INSERT INTO app.ads_campaign_drafts (workspace_id, id, company_id, profile_id, name,
          targeting, daily_budget_pence, start_date, bid_strategy, default_bid_pence, switch_on)
        VALUES (${own.workspaceId}::uuid, ${id}::uuid, ${profile.companyId}::uuid,
          ${input.profileId}::uuid, ${name}, ${input.targeting}, ${input.dailyBudgetPence},
          ${input.startDate}::date, ${input.bidStrategy}, ${input.defaultBidPence},
          ${input.switchOn})`.execute(trx);
      const words = <T extends { text: string; matchType: string }>(list: readonly T[]) => [
        ...new Map(list.map((w) => [`${w.matchType} ${adsKeywordKey(w.text)}`, w])).values(),
      ];
      const parts: [
        AdsPartKind,
        { text: string; matchType?: string; bidPence?: number | null }[],
      ][] = [
        ['campaign', [{ text: name }]],
        ['ad_group', [{ text: input.adGroupName }]],
        ['product', listed.map((l) => ({ text: l.sku }))],
        ['keyword', words(input.keywords)],
        ['negative', words(input.negatives)],
      ];
      const rows = parts.flatMap(([kind, list]) =>
        list.map((p, position) => ({
          workspace_id: own.workspaceId,
          profile_id: input.profileId,
          draft_id: id,
          company_id: profile.companyId,
          kind,
          position,
          text: p.text,
          match_type: p.matchType ?? null,
          bid_pence: p.bidPence ?? null,
        })),
      );
      await sql`
        INSERT INTO app.ads_draft_parts
        SELECT x.* FROM jsonb_populate_recordset(NULL::app.ads_draft_parts,
                                                 ${JSON.stringify(rows)}::jsonb) x`.execute(trx);
      await this.#changes.audit(own, by, id, null, {
        kind: 'campaign_create',
        state: input.switchOn ? 'enabled' : 'paused',
        budget_pence: input.dailyBudgetPence,
        bid_pence: input.defaultBidPence,
      });
      return readDraft(trx, own, id);
    });
  }

  /** The new campaigns that are not finished, newest first (T-1904): being made, or stopped. */
  list(
    ctx: TenantContext,
    asked: { companyId?: string; profileId?: string; page: PageSlice },
  ): Promise<{ items: AdsDraft[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, asked.companyId);
      const open = sql`d.workspace_id = ${ctx.workspaceId}::uuid AND h.done_at IS NULL
        AND (${asked.companyId ?? null}::uuid IS NULL OR d.company_id = ${asked.companyId ?? null}::uuid)
        AND (${asked.profileId ?? null}::uuid IS NULL OR d.profile_id = ${asked.profileId ?? null}::uuid)`;
      const { rows } = await selectDrafts(open, asked.page).execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM ${DRAFTS} WHERE ${open}`.execute(trx);
      return { items: rows.map(draftOf), total: Number(one(count).n) };
    });
  }

  get(ctx: TenantContext, id: string): Promise<AdsDraft> {
    return withTenantTransaction(this.#db, ctx, (trx) => readDraft(trx, ctx, id));
  }

  /**
   * Goes on from the part it stopped at, in a new write. A part that was sent is looked for first;
   * hours or minutes later it is there or it never came, so what is not found is sent.
   */
  resume(ctx: TenantContext, by: { userId: string; ip?: string }, id: string): Promise<AdsDraft> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      const { rows } = await sql<{ write_id: string; problem: string | null }>`
        SELECT h.write_id, h.problem FROM app.ads_changes h
         WHERE h.workspace_id = ${own.workspaceId}::uuid AND h.id = ${id}::uuid
           AND h.kind = 'campaign_create' FOR UPDATE`.execute(trx);
      const [row] = rows;
      if (row === undefined) throw new AdsEditRefused('not_found');
      if (row.problem === null) throw new AdsEditRefused('not_stopped');
      const draft = await readDraft(trx, own, id);
      const profile = await writableProfile(trx, own, draft.profileId);
      const writeId = await this.#queue(own, profile.channelAccountId, id, row.write_id, true);
      await sql`
        UPDATE app.ads_changes SET problem = NULL, write_id = ${writeId}::uuid
         WHERE workspace_id = ${own.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await sql`
        UPDATE app.ads_draft_parts SET sent_at = NULL
         WHERE workspace_id = ${own.workspaceId}::uuid AND draft_id = ${id}::uuid
           AND amazon_id IS NULL`.execute(trx);
      await this.#changes.audit(own, by, id, null, { kind: 'campaign_resume' });
      return readDraft(trx, own, id);
    });
  }

  // ---- The worker ------------------------------------------------------------------------------

  /** Undefined when there is nothing to do for this write any more. */
  open(ctx: TenantContext, writeId: string): Promise<AdsOpenDraft | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        id: string;
        profile_id: string;
        amazon_profile_id: string;
        writable: boolean;
        name: string;
        targeting: 'auto' | 'manual';
        budget: string;
        start_date: string;
        bid_strategy: AdsNewCampaignInput['bidStrategy'];
        bid: string;
        switch_on: boolean;
      }>`
        SELECT d.id, d.profile_id, p.amazon_profile_id, ${WRITABLE} AS writable, d.name, d.targeting,
               d.daily_budget_pence::text AS budget, d.start_date::text AS start_date,
               d.bid_strategy, d.default_bid_pence::text AS bid, d.switch_on
          FROM app.ads_changes h
          JOIN app.ads_campaign_drafts d ON d.workspace_id = h.workspace_id AND d.id = h.id
          JOIN app.ads_profiles p ON p.workspace_id = d.workspace_id AND p.id = d.profile_id
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.write_id = ${writeId}::uuid
           AND h.done_at IS NULL AND h.problem IS NULL`.execute(trx);
      const [d] = rows;
      if (d === undefined) return undefined;
      const { rows: parts } = await sql<{
        kind: AdsPartKind;
        position: string;
        text: string;
        match_type: AdsMatchType | null;
        bid: string | null;
        sent: boolean;
        amazon_id: string | null;
      }>`
        SELECT kind, position::text AS position, text, match_type, bid_pence::text AS bid,
               sent_at IS NOT NULL AS sent, amazon_id
          FROM app.ads_draft_parts
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND draft_id = ${d.id}::uuid
         ORDER BY kind, ads_draft_parts.position`.execute(trx);
      return {
        id: d.id,
        profileId: d.profile_id,
        amazonProfileId: d.amazon_profile_id,
        writable: d.writable,
        name: d.name,
        targeting: d.targeting,
        dailyBudgetPence: Number(d.budget),
        startDate: d.start_date,
        bidStrategy: d.bid_strategy,
        defaultBidPence: Number(d.bid),
        switchOn: d.switch_on,
        parts: parts.map((p) => ({
          kind: p.kind,
          position: Number(p.position),
          text: p.text,
          matchType: p.match_type,
          bidPence: p.bid === null ? null : Number(p.bid),
          sent: p.sent,
          amazonId: p.amazon_id,
        })),
      };
    });
  }

  /** `at`: just before the send. Null: Amazon said that it did not make them. */
  async markSent(
    ctx: TenantContext,
    draftId: string,
    parts: readonly Pick<AdsDraftPart, 'kind' | 'position'>[],
    at: Date | null,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        UPDATE app.ads_draft_parts p SET sent_at = ${at}
          FROM jsonb_to_recordset(${JSON.stringify(parts)}::jsonb) AS x (kind text, position bigint)
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.draft_id = ${draftId}::uuid
           AND p.kind = x.kind AND p.position = x.position AND p.amazon_id IS NULL`.execute(trx),
    );
  }

  /** Parts Amazon has, with its IDs. They are on the screens from now on. */
  async made(
    ctx: TenantContext,
    draft: Pick<AdsOpenDraft, 'id' | 'profileId'>,
    parts: readonly { kind: AdsPartKind; position: number; amazonId: string }[],
  ): Promise<void> {
    if (parts.length === 0) return;
    const at = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`
        SELECT 1 FROM app.ads_profiles
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${draft.profileId}::uuid
           FOR UPDATE`.execute(trx);
      const rows = parts.map((p) => ({
        kind: p.kind,
        position: p.position,
        amazon_id: p.amazonId,
        own_id: randomUUID(),
      }));
      const given = sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS x (kind text, position bigint, amazon_id text, own_id uuid)`;
      await sql`
        UPDATE app.ads_draft_parts p SET amazon_id = x.amazon_id
          FROM ${given}
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.draft_id = ${draft.id}::uuid
           AND p.kind = x.kind AND p.position = x.position`.execute(trx);
      // The daily read may have brought one of them already: Amazon's ID keeps it one row.
      const mine = sql`d.workspace_id = ${ctx.workspaceId}::uuid AND d.id = ${draft.id}::uuid`;
      await sql`
        INSERT INTO app.ads_campaigns (workspace_id, id, company_id, profile_id, amazon_campaign_id,
          name, ad_product, targeting, state, budget_period, budget_pence, start_date, bid_strategy,
          read_at)
        SELECT d.workspace_id, x.own_id, d.company_id, d.profile_id, x.amazon_id, d.name,
               'sponsored_products', d.targeting, 'paused', 'daily', d.daily_budget_pence,
               d.start_date, d.bid_strategy, ${at}
          FROM ${given} JOIN app.ads_campaign_drafts d ON ${mine}
         WHERE x.kind = 'campaign'
        ON CONFLICT (workspace_id, profile_id, amazon_campaign_id) DO NOTHING`.execute(trx);
      const campaign = sql`
        JOIN app.ads_draft_parts pc ON pc.workspace_id = d.workspace_id AND pc.draft_id = d.id
          AND pc.kind = 'campaign'
        JOIN app.ads_campaigns c ON c.workspace_id = d.workspace_id AND c.profile_id = d.profile_id
          AND c.amazon_campaign_id = pc.amazon_id`;
      await sql`
        UPDATE app.ads_changes h SET campaign_id = c.id
          FROM app.ads_campaign_drafts d ${campaign}
         WHERE ${mine} AND h.workspace_id = d.workspace_id AND h.id = d.id
           AND h.campaign_id IS NULL`.execute(trx);
      await sql`
        INSERT INTO app.ads_ad_groups (workspace_id, id, company_id, profile_id, campaign_id,
          amazon_ad_group_id, name, state, default_bid_pence, read_at)
        SELECT d.workspace_id, x.own_id, d.company_id, d.profile_id, c.id, x.amazon_id, p.text,
               'enabled', d.default_bid_pence, ${at}
          FROM ${given} JOIN app.ads_campaign_drafts d ON ${mine} ${campaign}
          JOIN app.ads_draft_parts p ON p.workspace_id = d.workspace_id AND p.draft_id = d.id
            AND p.kind = x.kind AND p.position = x.position
         WHERE x.kind = 'ad_group'
        ON CONFLICT (workspace_id, profile_id, amazon_ad_group_id) DO NOTHING`.execute(trx);
      await sql`
        INSERT INTO app.ads_targets (workspace_id, id, company_id, profile_id, campaign_id,
          ad_group_id, amazon_target_id, negative, kind, text, match_type, state, bid_pence, read_at)
        SELECT d.workspace_id, x.own_id, d.company_id, d.profile_id, c.id, g.id, x.amazon_id,
               x.kind = 'negative', 'keyword', p.text, p.match_type, 'enabled', p.bid_pence, ${at}
          FROM ${given} JOIN app.ads_campaign_drafts d ON ${mine} ${campaign}
          JOIN app.ads_draft_parts p ON p.workspace_id = d.workspace_id AND p.draft_id = d.id
            AND p.kind = x.kind AND p.position = x.position
          JOIN app.ads_draft_parts pg ON pg.workspace_id = d.workspace_id AND pg.draft_id = d.id
            AND pg.kind = 'ad_group'
          JOIN app.ads_ad_groups g ON g.workspace_id = d.workspace_id
            AND g.profile_id = d.profile_id AND g.amazon_ad_group_id = pg.amazon_id
         WHERE x.kind IN ('keyword', 'negative')
        ON CONFLICT (workspace_id, profile_id, amazon_target_id) DO NOTHING`.execute(trx);
    });
  }

  /** All its parts are at Amazon, and it is on when that was asked for. */
  async finish(ctx: TenantContext, draftId: string, switchedOn: boolean): Promise<void> {
    const at = this.#now();
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql`
        UPDATE app.ads_changes SET done_at = ${at}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${draftId}::uuid
           AND done_at IS NULL AND problem IS NULL RETURNING 1`.execute(trx);
      if (rows.length === 0 || !switchedOn) return;
      await sql`
        UPDATE app.ads_campaign_drafts SET switched_on = true
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${draftId}::uuid`.execute(trx);
      await sql`
        UPDATE app.ads_campaigns c SET state = 'enabled', read_at = ${at}
          FROM app.ads_changes h
         WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.id = ${draftId}::uuid
           AND c.workspace_id = h.workspace_id AND c.id = h.campaign_id`.execute(trx);
    });
  }

  /** A part was refused. What is there stays paused. */
  async stop(ctx: TenantContext, draftId: string, problem: AdsEditProblem): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        UPDATE app.ads_changes SET problem = ${problem}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${draftId}::uuid
           AND done_at IS NULL AND problem IS NULL`.execute(trx),
    );
  }

  async #queue(
    ctx: TenantContext,
    channelAccountId: string,
    draftId: string,
    after: string,
    resumed: boolean,
  ): Promise<string> {
    if (this.#enqueue === undefined) throw new Error('This repository cannot make Ads campaigns');
    const write = await this.#enqueue(ctx, {
      channelAccountId,
      provider: 'amazon_ads',
      operation: 'amazon_ads.campaign_create',
      urgent: false,
      idempotencyKey: `ads.create:${draftId}:${after}`,
      payload: { draft_id: draftId, resumed },
    });
    return write.id;
  }
}

/** Takes the profile, as every job does; refused when it may not be written to. */
async function writableProfile(
  trx: Trx,
  ctx: TenantContext,
  id: string,
): Promise<{ companyId: string; channelAccountId: string }> {
  const { rows } = await sql<{
    company_id: string;
    channel_account_id: string | null;
    writable: boolean;
  }>`
    SELECT p.company_id, p.channel_account_id, ${WRITABLE} AS writable FROM app.ads_profiles p
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${id}::uuid
       FOR UPDATE OF p`.execute(trx);
  const [p] = rows;
  if (p === undefined) throw new AdsEditRefused('not_found');
  if (!p.writable || p.channel_account_id === null) throw new AdsEditRefused('edit_refused');
  return { companyId: p.company_id, channelAccountId: p.channel_account_id };
}

const STEP_OF: Readonly<Record<AdsPartKind, AdsDraftStep>> = {
  campaign: 'campaign',
  ad_group: 'ad_group',
  product: 'products',
  keyword: 'keywords',
  negative: 'negatives',
};

interface DraftRow {
  id: string;
  profile_id: string;
  name: string;
  targeting: 'auto' | 'manual';
  switched_on: boolean;
  campaign_id: string | null;
  problem: AdsEditProblem | null;
  done: boolean;
  created_at: Date;
  open: AdsPartKind[];
}

/** A draft (`d`) and the edit that holds its result (`h`). */
const DRAFTS = sql`app.ads_campaign_drafts d
  JOIN app.ads_changes h ON h.workspace_id = d.workspace_id AND h.id = d.id`;

const selectDrafts = (where: RawBuilder<unknown>, page: PageSlice) => sql<DraftRow>`
    SELECT d.id, d.profile_id, d.name, d.targeting, d.switched_on, h.campaign_id, h.problem,
           h.done_at IS NOT NULL AS done, h.created_at,
           ARRAY(SELECT DISTINCT p.kind FROM app.ads_draft_parts p
                  WHERE p.workspace_id = d.workspace_id AND p.draft_id = d.id
                    AND p.amazon_id IS NULL) AS open
      FROM ${DRAFTS} WHERE ${where}
     ORDER BY h.created_at DESC, d.id LIMIT ${page.limit} OFFSET ${page.offset}`;

async function readDraft(trx: Trx, ctx: TenantContext, id: string): Promise<AdsDraft> {
  const { rows } = await selectDrafts(
    sql`d.workspace_id = ${ctx.workspaceId}::uuid AND d.id = ${id}::uuid`,
    { offset: 0, limit: 1 },
  ).execute(trx);
  const [d] = rows;
  if (d === undefined) throw new AdsEditRefused('not_found');
  return draftOf(d);
}

function draftOf(d: DraftRow): AdsDraft {
  const part = DRAFT_STEPS.find((k) => d.open.includes(k));
  return {
    id: d.id,
    profileId: d.profile_id,
    name: d.name,
    targeting: d.targeting,
    state: d.done ? 'done' : d.problem === null ? 'making' : 'stopped',
    step: part === undefined ? 'switch_on' : STEP_OF[part],
    problem: d.problem,
    switchedOn: d.switched_on,
    campaignId: d.campaign_id,
    createdAt: d.created_at,
  };
}
