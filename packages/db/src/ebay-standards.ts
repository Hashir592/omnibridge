import type { EbaySellerLevel, EbayStandardMetric, TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { EbayAccountRef } from './ebay-inbox.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

type Cycle = 'current' | 'projected';

/** eBay's seller standards of one cycle, in eBay's own figures (HLT-2). */
export interface EbayStandardsReading {
  level: EbaySellerLevel;
  evaluatedAt: Date | null;
  /** The month this evaluation is for, YYYY-MM. */
  month: string | null;
  metrics: Record<
    EbayStandardMetric,
    {
      value: number | null;
      count: number | null;
      of: number | null;
      level: EbaySellerLevel | null;
      from: string | null;
      to: string | null;
    }
  >;
}

export interface EbayStandardsCardRow {
  channelAccountId: string;
  companyId: string;
  current: EbayStandardsReading | null;
  projected: EbayStandardsReading | null;
  readAt: Date | null;
  failedAt: Date | null;
}

interface SnapshotSqlRow {
  channel_account_id: string;
  cycle: Cycle;
  level: EbaySellerLevel | null;
  evaluated_at: Date | null;
  month: string | null;
  metrics: EbayStandardsReading['metrics'] | null;
}

const reading = (r: SnapshotSqlRow | undefined): EbayStandardsReading | null =>
  r === undefined || r.level === null || r.metrics === null
    ? null
    : { level: r.level, evaluatedAt: r.evaluated_at, month: r.month, metrics: r.metrics };

/** eBay's health cards in db-main (T-1502): eBay's figures only, never beside Amazon's (HLT-3). */
export class EbayStandardsRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** When the account's standards were last read; null before the first time. */
  async readAt(ctx: TenantContext, channelAccountId: string): Promise<Date | null> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ read_at: Date | null }>`
        SELECT standards_read_at AS read_at FROM app.ebay_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
    return rows[0]?.read_at ?? null;
  }

  /**
   * Stores the day's reading of both cycles (a second one that day replaces it) and answers the
   * last figures there were before it.
   */
  async store(
    ctx: TenantContext,
    account: EbayAccountRef,
    read: Record<Cycle, EbayStandardsReading | null>,
    at: { day: string; now: Date; parserVersion: number },
  ): Promise<Record<Cycle, EbayStandardsReading | null>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<SnapshotSqlRow>`
        SELECT DISTINCT ON (cycle) channel_account_id, cycle, level, evaluated_at, month, metrics
          FROM app.ebay_standards_snapshots
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid AND level IS NOT NULL
         ORDER BY cycle, day DESC`.execute(trx);
      for (const cycle of ['current', 'projected'] as const) {
        const r = read[cycle];
        await sql`
          INSERT INTO app.ebay_standards_snapshots
            (workspace_id, channel_account_id, company_id, cycle, day, level, evaluated_at, month,
             metrics, parser_version, captured_at)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${cycle}, ${at.day}::date, ${r?.level ?? null},
                  ${r?.evaluatedAt ?? null}, ${r?.month ?? null},
                  ${r === null ? null : JSON.stringify(r.metrics)}::jsonb, ${at.parserVersion},
                  ${at.now})
          ON CONFLICT (workspace_id, channel_account_id, cycle, day) DO UPDATE
             SET level = excluded.level, evaluated_at = excluded.evaluated_at,
                 month = excluded.month, metrics = excluded.metrics,
                 parser_version = excluded.parser_version,
                 captured_at = excluded.captured_at`.execute(trx);
      }
      await sql`
        INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id,
                                       standards_read_at)
        VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${at.now})
        ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
           SET standards_read_at = excluded.standards_read_at,
               standards_failed_at = NULL`.execute(trx);
      return {
        current: reading(rows.find((r) => r.cycle === 'current')),
        projected: reading(rows.find((r) => r.cycle === 'projected')),
      };
    });
  }

  /** HLT-4: eBay's answer could not be read; the older figures stay, and the card says so. */
  async failed(ctx: TenantContext, account: EbayAccountRef, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id,
                                         standards_failed_at)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${at})
          ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
             SET standards_failed_at = excluded.standards_failed_at`.execute(trx),
    );
  }

  /** HLT-2: a card per eBay account in the caller's company scope, with its newest reading. */
  async cards(
    ctx: TenantContext,
    filter: { companyId?: string | undefined },
  ): Promise<EbayStandardsCardRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: accounts } = await sql<{
        id: string;
        company_id: string;
        read_at: Date | null;
        failed_at: Date | null;
      }>`
        SELECT c.id, c.company_id, a.standards_read_at AS read_at,
               a.standards_failed_at AS failed_at
          FROM app.channel_accounts c
          LEFT JOIN app.ebay_accounts a
            ON a.workspace_id = c.workspace_id AND a.channel_account_id = c.id
         WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.provider = 'ebay'
           AND c.archived_at IS NULL
           AND (${filter.companyId ?? null}::uuid IS NULL
                OR c.company_id = ${filter.companyId ?? null}::uuid)
         ORDER BY c.display_name, c.id`.execute(trx);
      const { rows: newest } = await sql<SnapshotSqlRow>`
        SELECT DISTINCT ON (channel_account_id, cycle)
               channel_account_id, cycle, level, evaluated_at, month, metrics
          FROM app.ebay_standards_snapshots
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ANY (${sql.val(accounts.map((a) => a.id))}::uuid[])
         ORDER BY channel_account_id, cycle, day DESC`.execute(trx);
      const of = (id: string, cycle: Cycle) =>
        reading(newest.find((r) => r.channel_account_id === id && r.cycle === cycle));
      return accounts.map((a) => ({
        channelAccountId: a.id,
        companyId: a.company_id,
        current: of(a.id, 'current'),
        projected: of(a.id, 'projected'),
        readAt: a.read_at,
        failedAt: a.failed_at,
      }));
    });
  }
}
