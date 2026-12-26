import { randomUUID } from 'node:crypto';
import { londonDate, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { purgeAccountData } from './account-purge.ts';
import { readFreshness, type AdsFreshness } from './ads-figures.ts';
import { linkAdsProfiles } from './amazon.ts';
import { AuditLog, type AuditActor } from './audit.ts';
import { pgCode } from './errors.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Amazon Ads accounts and their profiles (T-1901: ADS-2, AD-5, ADR-116 13). One account is one
 * consent of one company. Its 10-day clock is Amazon's (AMZ-13): a lost or ended consent and
 * Disconnect start it, and day 10 deletes everything of the account.
 */

export type AdsRefusal = 'not_found' | 'already_connected' | 'confirmation_required';

/** Nothing is saved. `already_connected` says nothing about where: it may be another workspace. */
export class AdsRefused extends Error {
  readonly code: AdsRefusal;

  constructor(code: AdsRefusal) {
    super(`refused: ${code}`);
    this.name = 'AdsRefused';
    this.code = code;
  }
}

export interface AdsProfileChoice {
  id: string;
  amazonProfileId: string;
  name: string | null;
  canEdit: boolean;
  picked: boolean;
  /** When not picked: the seller account with the profile's seller ID, as a suggestion. */
  amazonAccountId: string | null;
  /** Null when not picked. */
  freshness: AdsFreshness | null;
}

export interface AdsAccount {
  channelAccountId: string;
  companyId: string;
  authorisedAt: Date;
  profilesState: 'reading' | 'ready' | 'failed';
  deletion: { cause: 'revoked' | 'disconnected'; startedAt: Date; deletedAt: Date | null } | null;
  profiles: AdsProfileChoice[];
}

/** A picked profile, as the jobs need it. */
export interface AdsPickedProfile {
  id: string;
  companyId: string;
  channelAccountId: string;
  amazonProfileId: string;
  /** The London day its daily reports were last queued for. */
  refreshDay: string | null;
  structureReadAt: Date | null;
}

/** One Ads account whose data is held, for the hourly watch. */
export interface AdsWatchedAccount {
  channelAccountId: string;
  companyId: string;
  displayName: string;
  authorisedAt: Date;
  needsReauthAt: Date | null;
  deletion: AdsAccount['deletion'];
  deletionWarned: number | null;
}

export interface ListedAdsProfile {
  profileId: string;
  name: string | null;
  sellerId: string | null;
  advertiserAccountId: string | null;
  canEdit: boolean;
}

/**
 * ADR-116 (8): Amazon asked for all Ads data to go, of every workspace. Every account is at day 10
 * now: nothing more is read, nothing can be authorised again, and the next hourly watch deletes it
 * the usual way, with its certificate and its line in the journal a restore replays. As ob_owner, by
 * the operator command only. Answers how many accounts are still to be deleted.
 */
export async function endAllAds(db: Kysely<MainDb>, at: Date): Promise<number> {
  const workspaces = await db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.ads_queue', 'on', true)`.execute(trx);
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT workspace_id AS id FROM app.ads_accounts
       WHERE deleted_at IS NULL ORDER BY 1`.execute(trx);
    return rows;
  });
  let accounts = 0;
  for (const { id: workspaceId } of workspaces) {
    const { rows } = await withTenantTransaction(db, { workspaceId, companyIds: [] }, (trx) =>
      sql`UPDATE app.ads_accounts
             SET deletion_cause = 'disconnected',
                 deletion_started_at = least(deletion_started_at,
                                             ${at}::timestamptz - interval '10 days')
           WHERE workspace_id = ${workspaceId}::uuid AND deleted_at IS NULL
         RETURNING 1`.execute(trx),
    );
    accounts += rows.length;
  }
  return accounts;
}

export class AdsAccountRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
    this.#audit = new AuditLog(db);
  }

  /** Under the caller's company scope; undefined when it is no Ads account of theirs. */
  get(ctx: TenantContext, channelAccountId: string, now: Date): Promise<AdsAccount | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        company_id: string;
        authorised_at: Date;
        profiles_state: AdsAccount['profilesState'];
        deletion_cause: 'revoked' | 'disconnected' | null;
        deletion_started_at: Date | null;
        deleted_at: Date | null;
      }>`
        SELECT a.company_id, a.authorised_at, a.profiles_state, a.deletion_cause,
               a.deletion_started_at, a.deleted_at
          FROM app.ads_accounts a
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid
           AND a.channel_account_id = ${channelAccountId}::uuid`.execute(trx);
      const [a] = rows;
      if (a === undefined) return undefined;
      const { rows: profiles } = await sql<{
        id: string;
        amazon_profile_id: string;
        name: string | null;
        can_edit: boolean;
        picked: boolean;
        amazon_account_id: string | null;
      }>`
        SELECT p.id, p.amazon_profile_id, p.name, p.can_edit, p.picked,
               CASE WHEN p.picked THEN p.amazon_account_id
                    ELSE (SELECT s.channel_account_id FROM app.amazon_accounts s
                           WHERE s.workspace_id = p.workspace_id AND s.company_id = p.company_id
                             AND s.selling_partner_id = p.seller_id LIMIT 1) END AS amazon_account_id
          FROM app.ads_profiles p
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid
           AND p.channel_account_id = ${channelAccountId}::uuid
         ORDER BY p.name NULLS LAST, p.amazon_profile_id`.execute(trx);
      const picked = profiles.filter((p) => p.picked).map((p) => p.id);
      const fresh = await readFreshness(trx, ctx, londonDate(now), picked);
      return {
        channelAccountId,
        companyId: a.company_id,
        authorisedAt: a.authorised_at,
        profilesState: a.profiles_state,
        deletion:
          a.deletion_cause === null || a.deletion_started_at === null
            ? null
            : {
                cause: a.deletion_cause,
                startedAt: a.deletion_started_at,
                deletedAt: a.deleted_at,
              },
        profiles: profiles.map((p) => ({
          id: p.id,
          amazonProfileId: p.amazon_profile_id,
          name: p.name,
          canEdit: p.can_edit,
          picked: p.picked,
          amazonAccountId: p.amazon_account_id,
          freshness: fresh.get(p.id) ?? null,
        })),
      };
    });
  }

  /**
   * The admin gave the consent, for the first time or again; again also stops the clock of a lost
   * one. False, and nothing changes, when the account was disconnected or its data is deleted.
   */
  async authorise(
    ctx: TenantContext,
    input: { channelAccountId: string; companyId: string },
    at: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        INSERT INTO app.ads_accounts AS a
          (workspace_id, channel_account_id, company_id, authorised_at, created_at)
        VALUES (${ctx.workspaceId}::uuid, ${input.channelAccountId}::uuid,
                ${input.companyId}::uuid, ${at}, ${at})
        ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
           SET authorised_at = EXCLUDED.authorised_at, profiles_state = 'reading',
               deletion_cause = NULL, deletion_started_at = NULL, deletion_warned = NULL
         WHERE a.deleted_at IS NULL AND a.deletion_cause IS DISTINCT FROM 'disconnected'
        RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  // ---- Profiles (ADS-2) ------------------------------------------------------------------------

  /** Before the worker asks Amazon for the list again. False when the account is being deleted. */
  async askProfiles(ctx: TenantContext, channelAccountId: string): Promise<boolean> {
    return this.#profilesState(ctx, channelAccountId, 'reading');
  }

  async profilesFailed(ctx: TenantContext, channelAccountId: string): Promise<void> {
    await this.#profilesState(ctx, channelAccountId, 'failed');
  }

  async #profilesState(
    ctx: TenantContext,
    channelAccountId: string,
    state: AdsAccount['profilesState'],
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_accounts SET profiles_state = ${state}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at IS NULL RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /**
   * What Amazon lists for the consent. A picked profile it lists no more stays with its data, and
   * can no longer be edited; one that was not picked goes.
   */
  storeProfiles(
    ctx: TenantContext,
    account: { channelAccountId: string; companyId: string },
    listed: readonly ListedAdsProfile[],
    at: Date,
  ): Promise<void> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const ws = sql`${ctx.workspaceId}::uuid`;
      const id = sql`${account.channelAccountId}::uuid`;
      const { rows } = await sql`
        UPDATE app.ads_accounts SET profiles_state = 'ready'
         WHERE workspace_id = ${ws} AND channel_account_id = ${id}
           AND deletion_started_at IS NULL RETURNING 1`.execute(trx);
      if (rows.length === 0) return;
      const ids = listed.map((p) => p.profileId);
      await sql`
        DELETE FROM app.ads_profiles
         WHERE workspace_id = ${ws} AND channel_account_id = ${id} AND NOT picked
           AND amazon_profile_id <> ALL (${ids}::text[])`.execute(trx);
      await sql`
        UPDATE app.ads_profiles SET can_edit = false, updated_at = ${at}
         WHERE workspace_id = ${ws} AND channel_account_id = ${id} AND can_edit
           AND amazon_profile_id <> ALL (${ids}::text[])`.execute(trx);
      for (const p of listed) {
        await sql`
          INSERT INTO app.ads_profiles (workspace_id, id, company_id, source, channel_account_id,
            amazon_profile_id, name, seller_id, advertiser_account_id, can_edit, created_at, updated_at)
          VALUES (${ws}, ${randomUUID()}::uuid, ${account.companyId}::uuid, 'amazon', ${id},
            ${p.profileId}, ${p.name}, ${p.sellerId}, ${p.advertiserAccountId}, ${p.canEdit},
            ${at}, ${at})
          ON CONFLICT ON CONSTRAINT ads_profiles_listed DO UPDATE
             SET name = excluded.name, seller_id = excluded.seller_id,
                 advertiser_account_id = excluded.advertiser_account_id,
                 can_edit = excluded.can_edit, updated_at = excluded.updated_at`.execute(trx);
      }
      await linkAdsProfiles(trx, ctx);
    });
  }

  /**
   * ADS-2: the profiles OmniBridge works with, all of them. One that is left out loses its data at
   * once, so that needs `deleteRemoved`. A profile is in the whole database once; one that a
   * disconnected account of the same company still holds moves here, and the old data goes now
   * instead of on day 10.
   */
  setProfiles(
    ctx: TenantContext,
    by: { actor: AuditActor; ip?: string },
    input: {
      channelAccountId: string;
      profiles: readonly { amazonProfileId: string; amazonAccountId: string | null }[];
      deleteRemoved: boolean;
    },
    at: Date,
  ): Promise<{ added: string[] }> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const ws = sql`${bound.workspaceId}::uuid`;
      const { rows: accounts } = await sql<{ company_id: string }>`
        SELECT company_id FROM app.ads_accounts
         WHERE workspace_id = ${ws} AND channel_account_id = ${input.channelAccountId}::uuid
           AND deletion_started_at IS NULL FOR UPDATE`.execute(trx);
      const [account] = accounts;
      if (account === undefined) throw new AdsRefused('not_found');
      const { rows: known } = await sql<{
        id: string;
        amazon_profile_id: string;
        picked: boolean;
      }>`
        SELECT id, amazon_profile_id, picked FROM app.ads_profiles
         WHERE workspace_id = ${ws} AND channel_account_id = ${input.channelAccountId}::uuid
         ORDER BY amazon_profile_id FOR UPDATE`.execute(trx);
      const sellers = input.profiles.flatMap((p) => p.amazonAccountId ?? []);
      const { rows: mine } = await sql<{ id: string }>`
        SELECT id FROM app.channel_accounts
         WHERE workspace_id = ${ws} AND company_id = ${account.company_id}::uuid
           AND provider = 'amazon' AND id = ANY (${sellers}::uuid[])`.execute(trx);
      if (sellers.some((s) => mine.every((m) => m.id !== s))) throw new AdsRefused('not_found');

      const wanted = new Map(input.profiles.map((p) => [p.amazonProfileId, p.amazonAccountId]));
      const added: string[] = [];
      for (const id of wanted.keys()) {
        if (known.every((k) => k.amazon_profile_id !== id)) throw new AdsRefused('not_found');
      }
      const removed = known.filter((k) => k.picked && !wanted.has(k.amazon_profile_id));
      if (removed.length > 0 && !input.deleteRemoved) throw new AdsRefused('confirmation_required');
      const { rows: left } = await sql<{ id: string }>`
        SELECT p.id FROM app.ads_profiles p
          JOIN app.ads_accounts a ON a.workspace_id = p.workspace_id
            AND a.channel_account_id = p.channel_account_id
         WHERE p.workspace_id = ${ws} AND p.company_id = ${account.company_id}::uuid AND p.picked
           AND p.channel_account_id <> ${input.channelAccountId}::uuid
           AND p.amazon_profile_id = ANY (${[...wanted.keys()]}::text[])
           AND a.deletion_cause = 'disconnected'
         ORDER BY p.id FOR UPDATE OF p`.execute(trx);
      for (const p of [...removed, ...left]) {
        await sql`SELECT app.ads_profile_data_purge(${p.id}::uuid)`.execute(trx);
        await sql`
          UPDATE app.ads_profiles
             SET picked = false, amazon_account_id = NULL, structure_read_at = NULL,
                 refresh_day = NULL, updated_at = ${at}
           WHERE workspace_id = ${ws} AND id = ${p.id}::uuid`.execute(trx);
      }
      for (const p of known) {
        const seller = wanted.get(p.amazon_profile_id);
        if (seller === undefined) continue;
        if (!p.picked) added.push(p.id);
        await sql`
          UPDATE app.ads_profiles
             SET picked = true, amazon_account_id = ${seller}::uuid, updated_at = ${at}
           WHERE workspace_id = ${ws} AND id = ${p.id}::uuid`
          .execute(trx)
          .catch((err: unknown) => {
            // The picked profile is the only thing here that is unique.
            if (pgCode(err) === '23505') throw new AdsRefused('already_connected');
            throw err;
          });
      }
      await linkAdsProfiles(trx, bound);
      await this.#audit.record(bound, {
        action: 'advertising.profiles_changed',
        ...by,
        entityId: input.channelAccountId,
        before: { profile_ids: known.filter((k) => k.picked).map((k) => k.amazon_profile_id) },
        after: { profile_ids: [...wanted.keys()].sort() },
      });
      return { added };
    });
  }

  /** The picked profiles of one account, or of the whole workspace. */
  async picked(ctx: TenantContext, channelAccountId?: string): Promise<AdsPickedProfile[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        id: string;
        company_id: string;
        channel_account_id: string;
        amazon_profile_id: string;
        refresh_day: string | null;
        structure_read_at: Date | null;
      }>`
        SELECT p.id, p.company_id, p.channel_account_id, p.amazon_profile_id,
               p.refresh_day::text AS refresh_day, p.structure_read_at
          FROM app.ads_profiles p
          JOIN app.ads_accounts a ON a.workspace_id = p.workspace_id
            AND a.channel_account_id = p.channel_account_id
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.picked
           AND a.deletion_started_at IS NULL
           AND ${
             channelAccountId === undefined
               ? sql`true`
               : sql`p.channel_account_id = ${channelAccountId}::uuid`
           }
         ORDER BY p.id`.execute(trx),
    );
    return rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      channelAccountId: r.channel_account_id,
      amazonProfileId: r.amazon_profile_id,
      refreshDay: r.refresh_day,
      structureReadAt: r.structure_read_at,
    }));
  }

  /**
   * AD-6: when a seller account and the Ads account both left and both came back, nothing kept says
   * that the new seller account is the old one: Amazon's ID went on day 10, and the profile with the
   * Ads data. The order records stay by law, and Amazon gives an order number once. So a number that
   * the profile's account and one that left both have says it: the old account's payout charges are
   * for the adverts the reports hold again, and count once. Without such an order nothing is guessed.
   */
  async linkReturnedSellers(ctx: TenantContext): Promise<number> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        INSERT INTO app.ads_profile_sellers (workspace_id, profile_id, amazon_account_id, company_id)
        SELECT p.workspace_id, p.id, c.id, p.company_id
          FROM app.ads_profiles p
          JOIN app.channel_accounts c
            ON c.workspace_id = p.workspace_id AND c.company_id = p.company_id
           AND c.provider = 'amazon' AND c.id <> p.amazon_account_id
          LEFT JOIN app.amazon_accounts a
            ON a.workspace_id = c.workspace_id AND a.channel_account_id = c.id
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid
           AND (c.archived_at IS NOT NULL OR a.deletion_started_at IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM app.ads_profile_sellers s
                            WHERE s.workspace_id = p.workspace_id AND s.profile_id = p.id
                              AND s.amazon_account_id = c.id)
           AND EXISTS (
             SELECT 1 FROM app.orders n
               JOIN app.orders o ON o.workspace_id = n.workspace_id
                AND o.channel_account_id = c.id AND o.external_order_id = n.external_order_id
              WHERE n.workspace_id = p.workspace_id AND n.channel_account_id = p.amazon_account_id
                -- Only an order from before the old account left can be in both.
                AND n.placed_at < coalesce(c.archived_at, a.deletion_started_at))
        ON CONFLICT DO NOTHING RETURNING 1`.execute(trx),
    );
    return rows.length;
  }

  // ---- The 10-day clock (AD-5, AMZ-13) -----------------------------------------------------------

  /** A running or finished clock is kept as it is, so day 10 never moves later. */
  async startDeletion(
    ctx: TenantContext,
    channelAccountId: string,
    cause: 'revoked' | 'disconnected',
    at: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_accounts
             SET deletion_cause = ${cause}, deletion_started_at = ${at}, deletion_warned = NULL
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at IS NULL RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /** For the hourly watch. Of an archived workspace (PLAT-2) only the accounts with a clock. */
  async watched(ctx: TenantContext): Promise<AdsWatchedAccount[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        channel_account_id: string;
        company_id: string;
        display_name: string;
        authorised_at: Date;
        needs_reauth_at: Date | null;
        deletion_cause: 'revoked' | 'disconnected' | null;
        deletion_started_at: Date | null;
        deletion_warned: number | null;
      }>`
        SELECT a.channel_account_id, a.company_id, c.display_name, a.authorised_at,
               c.needs_reauth_at, a.deletion_cause, a.deletion_started_at,
               a.deletion_warned::integer AS deletion_warned
          FROM app.ads_accounts a
          JOIN app.channel_accounts c
            ON c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.deleted_at IS NULL
           AND (a.deletion_started_at IS NOT NULL OR EXISTS (
                 SELECT 1 FROM app.workspaces w
                  WHERE w.id = a.workspace_id AND w.status <> 'archived'))
         ORDER BY a.channel_account_id`.execute(trx),
    );
    return rows.map((r) => ({
      channelAccountId: r.channel_account_id,
      companyId: r.company_id,
      displayName: r.display_name,
      authorisedAt: r.authorised_at,
      needsReauthAt: r.needs_reauth_at,
      deletion:
        r.deletion_cause === null || r.deletion_started_at === null
          ? null
          : { cause: r.deletion_cause, startedAt: r.deletion_started_at, deletedAt: null },
      deletionWarned: r.deletion_warned,
    }));
  }

  /** False when that day's warning went out already, or the clock was stopped or started again. */
  async markWarned(
    ctx: TenantContext,
    channelAccountId: string,
    startedAt: Date,
    day: 1 | 5 | 9,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_accounts SET deletion_warned = ${day}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at = ${startedAt} AND deleted_at IS NULL
             AND coalesce(deletion_warned, 0) < ${day} RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /** Day 10. The row stays, IDs and dates only, for the certificate (DEL-3). */
  async markDeleted(
    ctx: TenantContext,
    channelAccountId: string,
    startedAt: Date,
    at: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_accounts SET deleted_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at = ${startedAt} AND deleted_at IS NULL
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /** The data of an account that `markDeleted` marked. Answers the rows per store. */
  purge(ctx: TenantContext, channelAccountId: string, at: Date): Promise<Record<string, number>> {
    return purgeAccountData(this.#db, ctx, 'ads_account_purge', channelAccountId, at);
  }
}
