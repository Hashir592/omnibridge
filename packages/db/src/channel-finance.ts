import { randomUUID } from 'node:crypto';
import {
  defaultFeeRule,
  feeAmounts,
  feeLabel,
  londonDate,
  pence,
  type FeeAmounts,
  type FeeChannel,
  type FeeRule,
  type FeeTreatment,
  type FeeVatSource,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog } from './audit.ts';
import {
  FinanceRefused,
  one,
  requireCompany,
  type FinanceActor,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * The channels' money in db-main (T-1701: FEE-1 to FEE-4, ADR-112): what the worker stores of each
 * account's fees, sales and payouts, and what the Finance tab shows of them. Rows are append-only;
 * company scope is row-level security. No name, memo or bank detail has a column here (FIN-4).
 */

export type EntryKind = 'sale' | 'refund' | 'fee' | 'reserve' | 'other';

/** What a transaction is besides its rows. */
export interface ChannelHead {
  transactionRef: string;
  orderRef: string | null;
  payoutRef: string | null;
  postedAt: Date;
}

/** One row of a transaction as a channel gives it (provider-kit's FinancePart). */
export interface ChannelPart {
  line: string;
  kind: EntryKind;
  code: string;
  /** Pence with the sign it has in the payout. */
  amount: number;
  /** The VAT in it when the channel says so, with the same sign. */
  vat: number | null;
}

/** A transaction whole, as the channel has it now: a part that is not in it is gone. */
export interface ChannelTransaction extends ChannelHead {
  parts: readonly ChannelPart[];
}

/** A row with the transaction it is of. */
export type ChannelEntry = ChannelHead & ChannelPart;

export type PayoutState = 'open' | 'on_its_way' | 'paid' | 'failed';

export interface ChannelPayout {
  payoutRef: string;
  state: PayoutState;
  net: number;
  opening: number;
  periodFrom: Date | null;
  periodTo: Date | null;
  paidAt: Date | null;
}

export interface FinanceAccount {
  channelAccountId: string;
  companyId: string;
  provider: FeeChannel;
}

export interface FinanceReadPosition {
  historyFrom: Date;
  readTo: Date;
  lastReadAt: Date | null;
}

export interface FinanceSourceRow {
  channelAccountId: string;
  companyId: string;
  provider: FeeChannel;
  reconnect: boolean;
  historyFrom: string | null;
  lastReadAt: Date | null;
  failing: boolean;
}

export interface OrderRef {
  id: string | null;
  orderRef: string;
}

export interface FeeTypeName {
  id: string;
  provider: FeeChannel;
  code: string;
  label: string;
}

export interface FeeRow {
  id: string;
  companyId: string;
  channelAccountId: string;
  feeType: FeeTypeName;
  transactionRef: string;
  order: OrderRef | null;
  chargedOn: string;
  countedOn: string | null;
  treatment: FeeTreatment | null;
  vatSource: FeeVatSource;
  net: bigint;
  vat: bigint;
  gross: bigint;
  reverseChargeVat: bigint;
}

export interface FeeTotals {
  net: bigint;
  vat: bigint;
  gross: bigint;
  reverseChargeVat: bigint;
}

export interface FeeFilter {
  companyId?: string;
  channelAccountId?: string;
  feeTypeId?: string;
  orderId?: string;
  vatSource?: FeeVatSource;
  from?: string;
  to?: string;
}

export interface FeeTypeRow extends FeeTypeName {
  treatment: FeeTreatment | null;
  includesVat: boolean | null;
  decidedBy: 'default' | 'admin' | null;
  decidedAt: Date | null;
  feeCount: number;
  gross: bigint;
  lastChargedOn: string | null;
}

export interface InvoiceVatRow {
  channelAccountId: string;
  companyId: string;
  /** YYYY-MM. */
  month: string;
  counted: bigint;
  invoice: bigint | null;
  filed: boolean;
}

/** FEE-4: every figure has the sign it has in the payout; the parts add up to `net`. */
export interface PayoutFigures {
  grossSales: bigint;
  refunds: bigint;
  fees: bigint;
  feeVat: bigint;
  reserves: bigint;
  other: bigint;
  unexplained: bigint;
  net: bigint;
}

export interface PayoutRow extends PayoutFigures {
  id: string;
  companyId: string;
  channelAccountId: string;
  payoutRef: string;
  state: PayoutState;
  periodFrom: string | null;
  periodTo: string | null;
  paidOn: string | null;
}

export interface PayoutEntryRow {
  id: string;
  kind: EntryKind;
  label: string;
  order: OrderRef | null;
  postedOn: string;
  amount: bigint;
}

export interface PayoutFilter {
  companyId?: string;
  channelAccountId?: string;
  from?: string;
  to?: string;
}

/** Rows written in one statement. */
const CHUNK = 500;
/** A paid payout whose rows do not add up yet is read again for this long. */
const SETTLE_DAYS = 14;

export class ChannelFinanceRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- What the worker stores ------------------------------------------------------------------

  /** Where this account's reading is; a new one starts `lookbackMs` ago. */
  position(
    ctx: TenantContext,
    account: FinanceAccount,
    now: Date,
    lookbackMs: number,
  ): Promise<FinanceReadPosition> {
    const from = new Date(now.getTime() - lookbackMs);
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ history_from: Date; read_to: Date; last_read_at: Date | null }>`
        INSERT INTO app.channel_finance_reads
               (workspace_id, channel_account_id, company_id, history_from, read_to)
        VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${from}, ${from})
        ON CONFLICT (workspace_id, channel_account_id)
          DO UPDATE SET company_id = excluded.company_id
        RETURNING history_from, read_to, last_read_at`.execute(trx);
      const row = one(rows);
      return { historyFrom: row.history_from, readTo: row.read_to, lastReadAt: row.last_read_at };
    });
  }

  /** The rows up to `to` are stored; it never goes back. */
  async readUpTo(ctx: TenantContext, channelAccountId: string, to: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.channel_finance_reads SET read_to = greatest(read_to, ${to}::timestamptz)
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
  }

  /** How a run ended: `ok` when everything up to its start is read. */
  async ran(ctx: TenantContext, channelAccountId: string, ok: boolean, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.channel_finance_reads
             SET last_read_at = CASE WHEN ${ok} THEN ${at}::timestamptz ELSE last_read_at END,
                 failed_at = CASE WHEN ${ok} THEN NULL ELSE ${at}::timestamptz END
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
  }

  /**
   * FEE-1: stores whole transactions, each once however often it is read. A transaction that comes
   * back with other figures, on another day in London or for another order, is corrected by new rows:
   * one that undoes the old and one with the new. A part it does not have any more is undone, so one
   * without any part takes back all it had. Only one run per account at a time (the job is serial
   * per account).
   */
  storeEntries(
    ctx: TenantContext,
    account: FinanceAccount,
    transactions: readonly ChannelTransaction[],
    now: Date,
  ): Promise<{ added: number }> {
    if (transactions.length === 0) return Promise.resolve({ added: 0 });
    // The same transaction twice in one answer: the last copy counts, whole.
    const each = new Map(transactions.map((t) => [t.transactionRef, t]));
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const refs = [...each.keys()];
      const id = account.channelAccountId;
      // Before the rows are read: what an admin decides meanwhile changes them (FEE-2). A fee that
      // is taken back needs its type too.
      const codes = await storedFeeCodes(trx, ctx, id, refs);
      for (const { parts } of each.values())
        for (const p of parts) if (p.kind === 'fee') codes.add(p.code);
      const types = await this.#feeTypes(trx, ctx, account.provider, [...codes].sort(), now);
      const before = await liveEntries(trx, ctx, id, refs);
      const rows: NewEntry[] = [];
      for (const { parts, ...head } of each.values()) {
        const stored = before.get(head.transactionRef) ?? new Map<string, StoredEntry>();
        for (const part of parts) {
          const e = { ...head, ...part };
          const old = stored.get(e.line);
          stored.delete(e.line);
          if (old === undefined) {
            rows.push({ ...e, revision: 1 });
            continue;
          }
          if (old.live && isSame(old, e)) continue;
          if (old.live) rows.push(undo(old, head));
          rows.push({ ...e, revision: old.revision + (old.live ? 2 : 1) });
        }
        // A part the channel no longer names.
        for (const old of stored.values()) if (old.live) rows.push(undo(old, head));
      }
      for (let i = 0; i < rows.length; i += CHUNK) {
        await insertEntries(trx, ctx, account, rows.slice(i, i + CHUNK), types, now);
      }
      await this.#linkPayouts(trx, ctx, id, [...each.values()]);
      return { added: rows.length };
    });
  }

  /** A row learns its payout when the channel says so, and follows it to another one. */
  async #linkPayouts(
    trx: Trx,
    ctx: TenantContext,
    channelAccountId: string,
    transactions: readonly ChannelTransaction[],
  ): Promise<void> {
    const links = transactions.flatMap(({ transactionRef: ref, payoutRef: payout }) =>
      payout === null ? [] : [{ ref, payout }],
    );
    if (links.length === 0) return;
    await sql`
      UPDATE app.channel_entries e SET payout_ref = l.payout
        FROM unnest(${links.map((l) => l.ref)}::text[], ${links.map((l) => l.payout)}::text[])
             AS l (ref, payout)
       WHERE e.workspace_id = ${ctx.workspaceId}::uuid
         AND e.channel_account_id = ${channelAccountId}::uuid
         AND e.transaction_ref = l.ref AND e.payout_ref IS DISTINCT FROM l.payout`.execute(trx);
  }

  /** The fee types of these codes, new ones with OmniBridge's own suggestion or none (FEE-2). */
  async #feeTypes(
    trx: Trx,
    ctx: TenantContext,
    provider: FeeChannel,
    codes: readonly string[],
    now: Date,
  ): Promise<Map<string, { id: string; rule: FeeRule | undefined }>> {
    if (codes.length === 0) return new Map();
    const values = codes.map((code) => {
      const rule = defaultFeeRule(provider, code);
      return sql`(${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${provider}, ${code},
        ${rule?.treatment ?? null}, ${rule?.includesVat ?? null}::boolean,
        ${rule === undefined ? null : 'default'}, ${rule === undefined ? null : now}::timestamptz,
        ${now})`;
    });
    await sql`
      INSERT INTO app.fee_types (workspace_id, id, provider, code, treatment, amount_includes_vat,
                                 decided_by, decided_at, created_at)
      VALUES ${sql.join(values)} ON CONFLICT ON CONSTRAINT fee_types_code DO NOTHING`.execute(trx);
    // Held until the rows are in: a decision made meanwhile waits, then works them out again too.
    const { rows } = await sql<{
      id: string;
      code: string;
      treatment: FeeTreatment | null;
      amount_includes_vat: boolean | null;
    }>`
      SELECT id, code, treatment, amount_includes_vat FROM app.fee_types
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND provider = ${provider}
         AND code = ANY (${[...codes]}::text[]) ORDER BY code FOR SHARE`.execute(trx);
    return new Map(
      rows.map((r) => [
        r.code,
        {
          id: r.id,
          rule:
            r.treatment === null
              ? undefined
              : { treatment: r.treatment, includesVat: r.amount_includes_vat },
        },
      ]),
    );
  }

  /** FEE-4: a payout as the channel has it now. A change means its rows are read again. */
  async storePayouts(
    ctx: TenantContext,
    account: FinanceAccount,
    payouts: readonly ChannelPayout[],
    now: Date,
  ): Promise<void> {
    if (payouts.length === 0) return;
    const day = (at: Date | null) => (at === null ? null : londonDate(at));
    // The same payout twice in one answer: the last one counts.
    const each = [...new Map(payouts.map((p) => [p.payoutRef, p])).values()];
    const values = each.map(
      (p) => sql`(${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${account.companyId}::uuid,
        ${account.channelAccountId}::uuid, ${p.payoutRef}, ${p.state}, ${p.net}, ${p.opening},
        ${day(p.periodFrom)}::date, ${day(p.periodTo)}::date, ${day(p.paidAt)}::date, ${now}, ${now})`,
    );
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`
        INSERT INTO app.channel_payouts AS p (workspace_id, id, company_id, channel_account_id,
          payout_ref, state, net_pence, opening_pence, period_from, period_to, paid_on,
          first_seen_at, updated_at)
        VALUES ${sql.join(values)}
        ON CONFLICT ON CONSTRAINT channel_payouts_ref DO UPDATE
          SET state = excluded.state, net_pence = excluded.net_pence,
              opening_pence = excluded.opening_pence, period_from = excluded.period_from,
              period_to = excluded.period_to, paid_on = excluded.paid_on,
              updated_at = excluded.updated_at, rows_read_at = NULL
        WHERE (p.state, p.net_pence, p.opening_pence, p.period_from, p.period_to, p.paid_on)
              IS DISTINCT FROM (excluded.state, excluded.net_pence, excluded.opening_pence,
                                excluded.period_from, excluded.period_to, excluded.paid_on)`.execute(
        trx,
      ),
    );
  }

  /**
   * The payouts whose rows still have to be read whole, oldest first: a closed one not read since it
   * last changed, and for two weeks one that does not add up (Amazon releases some rows late).
   */
  payoutsToRead(
    ctx: TenantContext,
    channelAccountId: string,
    now: Date,
    before: Date,
  ): Promise<string[]> {
    const settled = londonDate(new Date(now.getTime() - SETTLE_DAYS * 86_400_000));
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ payout_ref: string }>`
        SELECT p.payout_ref FROM app.channel_payouts p ${PAYOUT_SUMS}
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid
           AND p.channel_account_id = ${channelAccountId}::uuid AND p.state <> 'open'
           AND (p.rows_read_at IS NULL
                OR (p.rows_read_at < ${before}
                    AND coalesce(p.paid_on, p.period_to, p.first_seen_at::date) >= ${settled}::date
                    AND p.net_pence <> ${EXPLAINED}))
         ORDER BY p.first_seen_at, p.payout_ref`.execute(trx);
      return rows.map((r) => r.payout_ref);
    });
  }

  async payoutRead(
    ctx: TenantContext,
    channelAccountId: string,
    payoutRef: string,
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.channel_payouts SET rows_read_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND payout_ref = ${payoutRef}`.execute(trx),
    );
  }

  /** The start of the oldest payout that can still change, so that the next list reaches it. */
  oldestOpenPayout(ctx: TenantContext, channelAccountId: string): Promise<string | null> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ day: string | null }>`
        SELECT min(coalesce(period_from, first_seen_at::date))::text AS day FROM app.channel_payouts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
           AND state IN ('open', 'on_its_way')`.execute(trx);
      return rows[0]?.day ?? null;
    });
  }

  // ---- What the Finance tab shows --------------------------------------------------------------

  sources(ctx: TenantContext, companyId?: string): Promise<FinanceSourceRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, companyId);
      const { rows } = await sql<{
        id: string;
        company_id: string;
        provider: FeeChannel;
        reconnect: boolean;
        history_from: Date | null;
        last_read_at: Date | null;
        failing: boolean;
      }>`
        SELECT a.id, a.company_id, a.provider, a.needs_reauth_at IS NOT NULL AS reconnect,
               r.history_from, r.last_read_at, r.failed_at IS NOT NULL AS failing
          FROM app.channel_accounts a
          LEFT JOIN app.channel_finance_reads r
            ON r.workspace_id = a.workspace_id AND r.channel_account_id = a.id
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.provider IN ('amazon', 'ebay')
           AND a.archived_at IS NULL
           ${companyId === undefined ? sql`` : sql`AND a.company_id = ${companyId}::uuid`}
         ORDER BY a.created_at, a.id`.execute(trx);
      return rows.map((r) => ({
        channelAccountId: r.id,
        companyId: r.company_id,
        provider: r.provider,
        reconnect: r.reconnect,
        historyFrom:
          r.history_from === null || r.last_read_at === null ? null : londonDate(r.history_from),
        lastReadAt: r.last_read_at,
        failing: r.failing,
      }));
    });
  }

  /** Newest first. The totals are those of every matching row (FIN-2). */
  listFees(
    ctx: TenantContext,
    filter: FeeFilter,
    page: PageSlice,
  ): Promise<{ items: FeeRow[]; total: number; totals: FeeTotals }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const where = feeWhere(ctx, filter);
      const { rows } = await sql<FeeDbRow>`
        SELECT e.id, e.company_id, e.channel_account_id, e.fee_type_id, t.provider, t.code,
               e.transaction_ref, e.order_ref, o.id AS order_id, e.posted_on::text AS posted_on,
               e.period_date::text AS period_date, e.treatment, e.vat_source, e.net_pence,
               e.vat_pence, e.gross_pence, e.reverse_charge_vat_pence
          FROM app.channel_entries e
          JOIN app.fee_types t ON t.workspace_id = e.workspace_id AND t.id = e.fee_type_id
          ${ORDER_JOIN}
         WHERE ${where}
         ORDER BY e.posted_on DESC, e.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: sums } = await sql<Record<'n' | 'net' | 'vat' | 'gross' | 'reverse', string>>`
        SELECT count(*)::text AS n, coalesce(sum(e.net_pence), 0)::text AS net,
               coalesce(sum(e.vat_pence), 0)::text AS vat,
               coalesce(sum(e.gross_pence), 0)::text AS gross,
               coalesce(sum(e.reverse_charge_vat_pence), 0)::text AS reverse
          FROM app.channel_entries e
          ${filter.orderId === undefined ? sql`` : ORDER_JOIN}
         WHERE ${where}`.execute(trx);
      const sum = one(sums);
      return {
        items: rows.map(toFee),
        total: Number(sum.n),
        totals: {
          net: BigInt(sum.net),
          vat: BigInt(sum.vat),
          gross: BigInt(sum.gross),
          reverseChargeVat: BigInt(sum.reverse),
        },
      };
    });
  }

  /** FEE-2: the types that need a decision first. The counts are of the user's companies. */
  listFeeTypes(
    ctx: TenantContext,
    filter: { provider?: FeeChannel; undecided?: boolean },
  ): Promise<{ items: FeeTypeRow[]; undecided: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const all = await readFeeTypes(trx, ctx, sql`true`);
      const items = all.filter(
        (t) =>
          (filter.provider === undefined || t.provider === filter.provider) &&
          (filter.undecided === undefined || (t.treatment === null) === filter.undecided),
      );
      return { items, undecided: all.filter((t) => t.treatment === null).length };
    });
  }

  /**
   * FEE-2: an admin decides a type. The VAT of its fees is worked out again, except where the
   * channel gave it. The rules are `feeAmounts` of core, written for one statement; a test holds
   * the two together.
   */
  setFeeType(ctx: TenantContext, by: FinanceActor, id: string, rule: FeeRule): Promise<FeeTypeRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows } = await sql<{
        code: string;
        treatment: string | null;
        amount_includes_vat: boolean | null;
      }>`
        SELECT code, treatment, amount_includes_vat FROM app.fee_types
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid
         FOR NO KEY UPDATE`.execute(trx);
      const old = rows[0];
      if (old === undefined) throw new FinanceRefused('not_found');
      const includes = rule.treatment === 'uk_vat' ? rule.includesVat : null;
      await sql`
        UPDATE app.fee_types SET treatment = ${rule.treatment}, amount_includes_vat = ${includes},
               decided_by = 'admin', decided_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      // Also for the same answer: a period unlocked since then still has its fees as they were filed.
      await recalculate(trx, bound, id, rule);
      await this.#audit.record(bound, {
        action: 'fee_type.decided',
        ...by,
        entityId: id,
        before: { treatment: old.treatment, amount_includes_vat: old.amount_includes_vat },
        after: { code: old.code, treatment: rule.treatment, amount_includes_vat: includes },
      });
      return one(await readFeeTypes(trx, bound, sql`t.id = ${id}::uuid`));
    });
  }

  /** ADR-112 (5): a row per account and month with fees or an entered total, newest first. */
  listInvoiceVat(
    ctx: TenantContext,
    filter: { companyId?: string; channelAccountId?: string; fromMonth?: string; toMonth?: string },
    page: PageSlice,
  ): Promise<{ items: InvoiceVatRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const all = [sql`true`];
      if (filter.companyId !== undefined) all.push(sql`m.company_id = ${filter.companyId}::uuid`);
      if (filter.channelAccountId !== undefined)
        all.push(sql`m.channel_account_id = ${filter.channelAccountId}::uuid`);
      if (filter.fromMonth !== undefined)
        all.push(sql`m.month >= ${`${filter.fromMonth}-01`}::date`);
      if (filter.toMonth !== undefined) all.push(sql`m.month <= ${`${filter.toMonth}-01`}::date`);
      return readInvoiceVat(trx, ctx, sql.join(all, sql` AND `), page);
    });
  }

  /** ADR-112 (5): the VAT total of the channel's own invoice; null takes it away. */
  setInvoiceVat(
    ctx: TenantContext,
    by: FinanceActor,
    input: { channelAccountId: string; month: string; vat: bigint | null },
  ): Promise<InvoiceVatRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { rows: accounts } = await sql<{ company_id: string }>`
        SELECT company_id FROM app.channel_accounts
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${input.channelAccountId}::uuid
           AND provider IN ('amazon', 'ebay') FOR NO KEY UPDATE`.execute(trx);
      const companyId = accounts[0]?.company_id;
      if (companyId === undefined) throw new FinanceRefused('not_found');
      const month = `${input.month}-01`;
      const { rows: old } = await sql<{ vat_pence: string }>`
        SELECT vat_pence FROM app.channel_invoice_vat
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND channel_account_id = ${input.channelAccountId}::uuid AND month = ${month}::date`.execute(
        trx,
      );
      const before = old[0] === undefined ? null : BigInt(old[0].vat_pence);
      if (before !== input.vat) {
        await (
          input.vat === null
            ? sql`
              DELETE FROM app.channel_invoice_vat
               WHERE workspace_id = ${bound.workspaceId}::uuid
                 AND channel_account_id = ${input.channelAccountId}::uuid AND month = ${month}::date`
            : sql`
              INSERT INTO app.channel_invoice_vat
                     (workspace_id, channel_account_id, month, company_id, vat_pence, updated_at)
              VALUES (${bound.workspaceId}::uuid, ${input.channelAccountId}::uuid, ${month}::date,
                      ${companyId}::uuid, ${input.vat}, ${this.#now()})
              ON CONFLICT (workspace_id, channel_account_id, month) DO UPDATE
                SET vat_pence = excluded.vat_pence, updated_at = excluded.updated_at`
        ).execute(trx);
        await this.#audit.record(bound, {
          action: 'channel_invoice.vat_set',
          ...by,
          entityId: input.channelAccountId,
          before: { vat_pence: before === null ? null : Number(before) },
          after: {
            company_id: companyId,
            month: input.month,
            vat_pence: input.vat === null ? null : Number(input.vat),
          },
        });
      }
      const { items } = await readInvoiceVat(
        trx,
        bound,
        sql`m.channel_account_id = ${input.channelAccountId}::uuid AND m.month = ${month}::date`,
        { limit: 1, offset: 0 },
      );
      return (
        items[0] ?? {
          channelAccountId: input.channelAccountId,
          companyId,
          month: input.month,
          counted: 0n,
          invoice: null,
          filed: false,
        }
      );
    });
  }

  /** FEE-4: payouts not paid yet first, then the newest. `from` and `to` are on the day paid. */
  listPayouts(
    ctx: TenantContext,
    filter: PayoutFilter,
    page: PageSlice,
  ): Promise<{ items: PayoutRow[]; total: number; totals: PayoutFigures }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const all = [sql`p.workspace_id = ${ctx.workspaceId}::uuid`];
      if (filter.companyId !== undefined) all.push(sql`p.company_id = ${filter.companyId}::uuid`);
      if (filter.channelAccountId !== undefined)
        all.push(sql`p.channel_account_id = ${filter.channelAccountId}::uuid`);
      if (filter.from !== undefined) all.push(sql`p.paid_on >= ${filter.from}::date`);
      if (filter.to !== undefined) all.push(sql`p.paid_on <= ${filter.to}::date`);
      const where = sql.join(all, sql` AND `);
      const { rows } = await sql<PayoutDbRow>`
        SELECT ${PAYOUT_COLUMNS} FROM app.channel_payouts p ${PAYOUT_SUMS} WHERE ${where}
         ORDER BY p.paid_on DESC NULLS FIRST, p.period_to DESC NULLS FIRST, p.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: sums } = await sql<FiguresDbRow & { n: string }>`
        SELECT count(*)::text AS n, coalesce(sum(s.sales), 0)::text AS sales,
               coalesce(sum(s.refunds), 0)::text AS refunds, coalesce(sum(s.fees), 0)::text AS fees,
               coalesce(sum(s.fee_vat), 0)::text AS fee_vat,
               coalesce(sum(s.reserves + p.opening_pence), 0)::text AS reserves,
               coalesce(sum(s.other), 0)::text AS other, coalesce(sum(p.net_pence), 0)::text AS net
          FROM app.channel_payouts p ${PAYOUT_SUMS} WHERE ${where}`.execute(trx);
      const sum = one(sums);
      return { items: rows.map(toPayout), total: Number(sum.n), totals: figures(sum) };
    });
  }

  /** FIN-2: one payout and its rows, which add up to its figures. */
  getPayout(
    ctx: TenantContext,
    id: string,
    kind: EntryKind | undefined,
    page: PageSlice,
  ): Promise<{ payout: PayoutRow; rows: { items: PayoutEntryRow[]; total: number } }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: found } = await sql<PayoutDbRow & { provider: FeeChannel }>`
        SELECT ${PAYOUT_COLUMNS}, a.provider FROM app.channel_payouts p ${PAYOUT_SUMS}
          JOIN app.channel_accounts a
            ON a.workspace_id = p.workspace_id AND a.id = p.channel_account_id
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${id}::uuid`.execute(trx);
      const payout = found[0];
      if (payout === undefined) throw new FinanceRefused('not_found');
      const of = sql`
        SELECT e.id, e.kind, e.code, e.order_ref, o.id AS order_id, e.posted_on,
               CASE WHEN e.kind = 'fee' THEN -e.gross_pence ELSE e.amount_pence END AS amount
          FROM app.channel_entries e ${ORDER_JOIN}
         WHERE e.workspace_id = ${ctx.workspaceId}::uuid
           AND e.channel_account_id = ${payout.channel_account_id}::uuid
           AND e.payout_ref = ${payout.payout_ref}
        UNION ALL
        SELECT p.id, 'reserve', ${CARRIED_OVER}, NULL, NULL,
               coalesce(p.period_from, p.first_seen_at::date), p.opening_pence
          FROM app.channel_payouts p
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${id}::uuid
           AND p.opening_pence <> 0`;
      const where = kind === undefined ? sql`true` : sql`x.kind = ${kind}`;
      const { rows } = await sql<{
        id: string;
        kind: EntryKind;
        code: string;
        order_ref: string | null;
        order_id: string | null;
        posted_on: string;
        amount: string;
        n: string;
      }>`
        SELECT x.id, x.kind, x.code, x.order_ref, x.order_id, x.posted_on::text AS posted_on,
               x.amount::text AS amount
          FROM (${of}) x WHERE ${where}
         ORDER BY x.posted_on DESC, x.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM (${of}) x WHERE ${where}`.execute(trx);
      return {
        payout: toPayout(payout),
        rows: {
          items: rows.map((r) => ({
            id: r.id,
            kind: r.kind,
            label: rowLabel(payout.provider, r.kind, r.code, BigInt(r.amount)),
            order: orderRef(r),
            postedOn: r.posted_on,
            amount: BigInt(r.amount),
          })),
          total: Number(one(count).n),
        },
      };
    });
  }
}

// ---- Storing rows --------------------------------------------------------------------------------

type NewEntry = ChannelEntry & {
  revision: number;
  /** What the row it undoes says, which may be frozen in a filed period (VQ-3). */
  undoes?: FeeAmounts;
};

interface StoredEntry extends ChannelEntry {
  revision: number;
  /** False when the last row of this line undoes the one before it. */
  live: boolean;
  fee: FeeAmounts | undefined;
}

/** The codes of the fees stored for these transactions. */
async function storedFeeCodes(
  trx: Trx,
  ctx: TenantContext,
  channelAccountId: string,
  refs: readonly string[],
): Promise<Set<string>> {
  const { rows } = await sql<{ code: string }>`
    SELECT DISTINCT code FROM app.channel_entries
     WHERE workspace_id = ${ctx.workspaceId}::uuid
       AND channel_account_id = ${channelAccountId}::uuid
       AND transaction_ref = ANY (${refs}::text[]) AND kind = 'fee'`.execute(trx);
  return new Set(rows.map((r) => r.code));
}

/** Nothing to correct. The day is London's: another minute, or another way to write it, is none. */
const isSame = (old: ChannelEntry, now: ChannelEntry): boolean =>
  old.amount === now.amount &&
  old.vat === now.vat &&
  old.orderRef === now.orderRef &&
  londonDate(old.postedAt) === londonDate(now.postedAt);

/** The last row of each line: an odd revision is what counts, an even one undid it. */
async function liveEntries(
  trx: Trx,
  ctx: TenantContext,
  channelAccountId: string,
  refs: readonly string[],
): Promise<Map<string, Map<string, StoredEntry>>> {
  const { rows } = await sql<{
    transaction_ref: string;
    line: string;
    revision: string;
    kind: EntryKind;
    code: string;
    order_ref: string | null;
    payout_ref: string | null;
    posted_at: Date;
    amount_pence: string;
    channel_vat_pence: string | null;
    treatment: FeeTreatment | null;
    vat_source: FeeVatSource | null;
    net_pence: string | null;
    vat_pence: string | null;
    gross_pence: string | null;
    reverse_charge_vat_pence: string | null;
  }>`
    SELECT DISTINCT ON (transaction_ref, line) transaction_ref, line, revision, kind, code,
           order_ref, payout_ref, posted_at, amount_pence, channel_vat_pence, treatment, vat_source,
           net_pence, vat_pence, gross_pence, reverse_charge_vat_pence
      FROM app.channel_entries
     WHERE workspace_id = ${ctx.workspaceId}::uuid
       AND channel_account_id = ${channelAccountId}::uuid
       AND transaction_ref = ANY (${refs}::text[])
     ORDER BY transaction_ref, line, revision DESC`.execute(trx);
  const out = new Map<string, Map<string, StoredEntry>>();
  for (const r of rows) {
    const lines = out.get(r.transaction_ref) ?? new Map<string, StoredEntry>();
    const revision = Number(r.revision);
    lines.set(r.line, {
      transactionRef: r.transaction_ref,
      line: r.line,
      revision,
      live: revision % 2 === 1,
      kind: r.kind,
      code: r.code,
      amount: Number(r.amount_pence),
      vat: r.channel_vat_pence === null ? null : Number(r.channel_vat_pence),
      orderRef: r.order_ref,
      payoutRef: r.payout_ref,
      postedAt: r.posted_at,
      fee:
        r.vat_source === null
          ? undefined
          : {
              treatment: r.treatment,
              source: r.vat_source,
              net: pence(BigInt(r.net_pence ?? 0)),
              vat: pence(BigInt(r.vat_pence ?? 0)),
              gross: pence(BigInt(r.gross_pence ?? 0)),
              reverseChargeVat: pence(BigInt(r.reverse_charge_vat_pence ?? 0)),
            },
    });
    out.set(r.transaction_ref, lines);
  }
  return out;
}

/** The row that takes `old` back on its own day, in the payout the transaction is in now. */
function undo(old: StoredEntry, now: ChannelHead): NewEntry {
  return {
    ...old,
    revision: old.revision + 1,
    amount: -old.amount,
    vat: old.vat === null ? null : -old.vat,
    payoutRef: now.payoutRef ?? old.payoutRef,
    ...(old.fee === undefined
      ? {}
      : {
          undoes: {
            ...old.fee,
            net: pence(0n - old.fee.net),
            vat: pence(0n - old.fee.vat),
            gross: pence(0n - old.fee.gross),
            reverseChargeVat: pence(0n - old.fee.reverseChargeVat),
          },
        }),
  };
}

async function insertEntries(
  trx: Trx,
  ctx: TenantContext,
  account: FinanceAccount,
  rows: readonly NewEntry[],
  types: ReadonlyMap<string, { id: string; rule: FeeRule | undefined }>,
  now: Date,
): Promise<void> {
  const values = rows.map((e) => {
    const day = londonDate(e.postedAt);
    const type = e.kind === 'fee' ? types.get(e.code) : undefined;
    // A fee's own figures are costs: the other sign than in the payout.
    const fee =
      type === undefined
        ? undefined
        : (e.undoes ??
          feeAmounts(
            pence(BigInt(-e.amount)),
            e.vat === null ? null : pence(BigInt(-e.vat)),
            type.rule,
          ));
    return sql`(${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${account.companyId}::uuid,
      ${account.channelAccountId}::uuid, ${e.transactionRef}, ${e.line}, ${e.revision}, ${e.kind},
      ${e.code}, ${e.orderRef}, ${e.payoutRef}, ${e.postedAt}, ${day}::date,
      app.vat_open_day(${account.companyId}::uuid, ${day}::date),
      ${e.amount}, ${e.vat}::bigint, ${type?.id ?? null}::uuid, ${fee?.treatment ?? null},
      ${fee?.source ?? null}, ${fee?.net ?? null}::bigint, ${fee?.vat ?? null}::bigint,
      ${fee?.gross ?? null}::bigint, ${fee?.reverseChargeVat ?? null}::bigint, ${now})`;
  });
  await sql`
    INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id,
      transaction_ref, line, revision, kind, code, order_ref, payout_ref, posted_at, posted_on,
      period_date, amount_pence, channel_vat_pence, fee_type_id, treatment, vat_source, net_pence,
      vat_pence, gross_pence, reverse_charge_vat_pence, created_at)
    VALUES ${sql.join(values)}`.execute(trx);
}

/**
 * `feeAmounts` for every fee of one type the channel gave no VAT for (half up on the size). A fee
 * of a filed period stays as it was filed, and so does the row that undoes it or that it undoes
 * (VQ-3): the two always cancel out.
 */
async function recalculate(
  trx: Trx,
  ctx: TenantContext,
  feeTypeId: string,
  rule: FeeRule,
): Promise<void> {
  const cost = sql`(-e.amount_pence)`;
  const share = (over: number) =>
    sql`(sign(${cost})::bigint * ((abs(${cost}) * 4000 + ${over}) / (2 * ${over}::bigint)))`;
  const inside = rule.treatment === 'uk_vat' && rule.includesVat !== false;
  const vat = rule.treatment !== 'uk_vat' ? sql`0::bigint` : share(inside ? 12_000 : 10_000);
  const reverse = rule.treatment === 'reverse_charge' ? share(10_000) : sql`0::bigint`;
  // A type is reverse charged although the channel says 0: its 0 only confirms that.
  const givenZero = rule.treatment === 'reverse_charge';
  // No period can be filed from here to the end of the transaction.
  await sql`
    SELECT app.vat_open_day(c.company_id, current_date)
      FROM (SELECT DISTINCT company_id FROM app.channel_entries
             WHERE workspace_id = ${ctx.workspaceId}::uuid AND fee_type_id = ${feeTypeId}::uuid) c`.execute(
    trx,
  );
  const filed = (row: string) => sql`EXISTS (
    SELECT 1 FROM app.vat_filings f
     WHERE f.workspace_id = e.workspace_id AND f.company_id = e.company_id AND f.unlocked_at IS NULL
       AND ${sql.ref(`${row}.period_date`)} BETWEEN f.period_from AND f.period_to)`;
  const open = sql`NOT ${filed('e')} AND NOT EXISTS (
    SELECT 1 FROM app.channel_entries w
     WHERE w.workspace_id = e.workspace_id AND w.channel_account_id = e.channel_account_id
       AND w.transaction_ref = e.transaction_ref AND w.line = e.line
       AND w.revision = e.revision + CASE WHEN e.revision % 2 = 0 THEN -1 ELSE 1 END
       AND ${filed('w')})`;
  await sql`
    UPDATE app.channel_entries e
       SET treatment = ${rule.treatment}, vat_source = 'derived', vat_pence = ${vat},
           net_pence = ${inside ? sql`${cost} - ${vat}` : cost},
           gross_pence = ${inside ? cost : sql`${cost} + ${vat}`},
           reverse_charge_vat_pence = ${reverse}
     WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.fee_type_id = ${feeTypeId}::uuid
       AND e.kind = 'fee'
       AND (e.channel_vat_pence IS NULL
            ${givenZero ? sql`OR e.channel_vat_pence = 0` : sql``})
       AND ${open}`.execute(trx);
  if (givenZero) return;
  // One that was reverse charged on a channel's 0 goes back to what the channel said.
  await sql`
    UPDATE app.channel_entries e
       SET treatment = 'no_vat', vat_source = 'channel', vat_pence = 0, net_pence = ${cost},
           gross_pence = ${cost}, reverse_charge_vat_pence = 0
     WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.fee_type_id = ${feeTypeId}::uuid
       AND e.kind = 'fee' AND e.channel_vat_pence = 0 AND e.vat_source <> 'channel'
       AND ${open}`.execute(trx);
}

// ---- Reading ---------------------------------------------------------------------------------------

/** The order a row names, when OmniBridge holds it and the user may see it. */
const ORDER_JOIN = sql`LEFT JOIN app.orders o
  ON o.workspace_id = e.workspace_id AND o.channel_account_id = e.channel_account_id
 AND o.external_order_id = e.order_ref`;

interface FeeDbRow {
  id: string;
  company_id: string;
  channel_account_id: string;
  fee_type_id: string;
  provider: FeeChannel;
  code: string;
  transaction_ref: string;
  order_ref: string | null;
  order_id: string | null;
  posted_on: string;
  period_date: string;
  treatment: FeeTreatment | null;
  vat_source: FeeVatSource;
  net_pence: string;
  vat_pence: string;
  gross_pence: string;
  reverse_charge_vat_pence: string;
}

const orderRef = (r: { order_ref: string | null; order_id: string | null }): OrderRef | null =>
  r.order_ref === null ? null : { id: r.order_id, orderRef: r.order_ref };

function toFee(r: FeeDbRow): FeeRow {
  return {
    id: r.id,
    companyId: r.company_id,
    channelAccountId: r.channel_account_id,
    feeType: {
      id: r.fee_type_id,
      provider: r.provider,
      code: r.code,
      label: feeLabel(r.provider, r.code),
    },
    transactionRef: r.transaction_ref,
    order: orderRef(r),
    chargedOn: r.posted_on,
    countedOn: r.period_date === r.posted_on ? null : r.period_date,
    treatment: r.treatment,
    vatSource: r.vat_source,
    net: BigInt(r.net_pence),
    vat: BigInt(r.vat_pence),
    gross: BigInt(r.gross_pence),
    reverseChargeVat: BigInt(r.reverse_charge_vat_pence),
  };
}

function feeWhere(ctx: TenantContext, f: FeeFilter): RawBuilder<unknown> {
  const all = [sql`e.workspace_id = ${ctx.workspaceId}::uuid`, sql`e.kind = 'fee'`];
  if (f.companyId !== undefined) all.push(sql`e.company_id = ${f.companyId}::uuid`);
  if (f.channelAccountId !== undefined)
    all.push(sql`e.channel_account_id = ${f.channelAccountId}::uuid`);
  if (f.feeTypeId !== undefined) all.push(sql`e.fee_type_id = ${f.feeTypeId}::uuid`);
  if (f.orderId !== undefined) all.push(sql`o.id = ${f.orderId}::uuid`);
  if (f.vatSource !== undefined) all.push(sql`e.vat_source = ${f.vatSource}`);
  if (f.from !== undefined) all.push(sql`e.posted_on >= ${f.from}::date`);
  if (f.to !== undefined) all.push(sql`e.posted_on <= ${f.to}::date`);
  return sql.join(all, sql` AND `);
}

async function readFeeTypes(
  trx: Trx,
  ctx: TenantContext,
  where: RawBuilder<unknown>,
): Promise<FeeTypeRow[]> {
  const { rows } = await sql<{
    id: string;
    provider: FeeChannel;
    code: string;
    treatment: FeeTreatment | null;
    amount_includes_vat: boolean | null;
    decided_by: 'default' | 'admin' | null;
    decided_at: Date | null;
    n: string;
    gross: string;
    last_on: string | null;
  }>`
    SELECT t.id, t.provider, t.code, t.treatment, t.amount_includes_vat, t.decided_by, t.decided_at,
           f.n::text AS n, f.gross::text AS gross, f.last_on::text AS last_on
      FROM app.fee_types t
      CROSS JOIN LATERAL (
        SELECT count(*) AS n, coalesce(sum(e.gross_pence), 0) AS gross, max(e.posted_on) AS last_on
          FROM app.channel_entries e
         WHERE e.workspace_id = t.workspace_id AND e.fee_type_id = t.id AND e.kind = 'fee') f
     WHERE t.workspace_id = ${ctx.workspaceId}::uuid AND ${where}`.execute(trx);
  return rows
    .map((r) => ({
      id: r.id,
      provider: r.provider,
      code: r.code,
      label: feeLabel(r.provider, r.code),
      treatment: r.treatment,
      includesVat: r.amount_includes_vat,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at,
      feeCount: Number(r.n),
      gross: BigInt(r.gross),
      lastChargedOn: r.last_on,
    }))
    .sort(
      (a, b) =>
        Number(a.treatment !== null) - Number(b.treatment !== null) ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id),
    );
}

async function readInvoiceVat(
  trx: Trx,
  ctx: TenantContext,
  where: RawBuilder<unknown>,
  page: PageSlice,
): Promise<{ items: InvoiceVatRow[]; total: number }> {
  const from = sql`(
    SELECT coalesce(f.channel_account_id, i.channel_account_id) AS channel_account_id,
           coalesce(f.company_id, i.company_id) AS company_id, coalesce(f.month, i.month) AS month,
           coalesce(f.vat, 0) AS counted, i.vat_pence AS invoice
      FROM (SELECT e.channel_account_id, e.company_id, date_trunc('month', e.posted_on)::date AS month,
                   sum(e.vat_pence) AS vat
              FROM app.channel_entries e
             WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.kind = 'fee'
             GROUP BY 1, 2, 3) f
      FULL JOIN (SELECT v.channel_account_id, v.company_id, v.month, v.vat_pence
                   FROM app.channel_invoice_vat v
                  WHERE v.workspace_id = ${ctx.workspaceId}::uuid) i
        ON i.channel_account_id = f.channel_account_id AND i.company_id = f.company_id
       AND i.month = f.month) m`;
  // VQ-3: the total counts on the month's last day.
  const filed = sql`EXISTS (
    SELECT 1 FROM app.vat_filings p
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.company_id = m.company_id
       AND p.unlocked_at IS NULL
       AND (m.month + interval '1 month' - interval '1 day')::date
           BETWEEN p.period_from AND p.period_to)`;
  const { rows } = await sql<{
    channel_account_id: string;
    company_id: string;
    month: string;
    counted: string;
    invoice: string | null;
    filed: boolean;
  }>`
    SELECT m.channel_account_id, m.company_id, to_char(m.month, 'YYYY-MM') AS month,
           m.counted::text AS counted, m.invoice::text AS invoice, ${filed} AS filed
      FROM ${from} WHERE ${where}
     ORDER BY m.month DESC, m.channel_account_id, m.company_id
     LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
  const { rows: count } = await sql<{ n: string }>`
    SELECT count(*)::text AS n FROM ${from} WHERE ${where}`.execute(trx);
  return {
    items: rows.map((r) => ({
      channelAccountId: r.channel_account_id,
      companyId: r.company_id,
      month: r.month,
      counted: BigInt(r.counted),
      invoice: r.invoice === null ? null : BigInt(r.invoice),
      filed: r.filed,
    })),
    total: Number(one(count).n),
  };
}

interface FiguresDbRow {
  sales: string;
  refunds: string;
  fees: string;
  fee_vat: string;
  reserves: string;
  other: string;
  net: string;
}

interface PayoutDbRow extends FiguresDbRow {
  id: string;
  company_id: string;
  channel_account_id: string;
  payout_ref: string;
  state: PayoutState;
  period_from: string | null;
  period_to: string | null;
  paid_on: string | null;
}

/** The rows of a payout, summed per kind. A fee counts with its VAT, however it was worked out. */
const PAYOUT_SUMS = sql`CROSS JOIN LATERAL (
  SELECT coalesce(sum(e.amount_pence) FILTER (WHERE e.kind = 'sale'), 0) AS sales,
         coalesce(sum(e.amount_pence) FILTER (WHERE e.kind = 'refund'), 0) AS refunds,
         coalesce(-sum(e.gross_pence) FILTER (WHERE e.kind = 'fee'), 0) AS fees,
         coalesce(-sum(e.vat_pence) FILTER (WHERE e.kind = 'fee'), 0) AS fee_vat,
         coalesce(sum(e.amount_pence) FILTER (WHERE e.kind = 'reserve'), 0) AS reserves,
         coalesce(sum(e.amount_pence) FILTER (WHERE e.kind = 'other'), 0) AS other
    FROM app.channel_entries e
   WHERE e.workspace_id = p.workspace_id AND e.channel_account_id = p.channel_account_id
     AND e.payout_ref = p.payout_ref) s`;
const EXPLAINED = sql`(s.sales + s.refunds + s.fees + s.reserves + p.opening_pence + s.other)`;
const PAYOUT_COLUMNS = sql`p.id, p.company_id, p.channel_account_id, p.payout_ref, p.state,
  p.period_from::text AS period_from, p.period_to::text AS period_to, p.paid_on::text AS paid_on,
  s.sales::text AS sales, s.refunds::text AS refunds, s.fees::text AS fees,
  s.fee_vat::text AS fee_vat, (s.reserves + p.opening_pence)::text AS reserves,
  s.other::text AS other, p.net_pence::text AS net`;

function figures(r: FiguresDbRow): PayoutFigures {
  const [grossSales, refunds, fees, reserves, other, net] = [
    r.sales,
    r.refunds,
    r.fees,
    r.reserves,
    r.other,
    r.net,
  ].map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint];
  return {
    grossSales,
    refunds,
    fees,
    feeVat: BigInt(r.fee_vat),
    reserves,
    other,
    unexplained: net - grossSales - refunds - fees - reserves - other,
    net,
  };
}

function toPayout(r: PayoutDbRow): PayoutRow {
  return {
    id: r.id,
    companyId: r.company_id,
    channelAccountId: r.channel_account_id,
    payoutRef: r.payout_ref,
    state: r.state,
    periodFrom: r.period_from,
    periodTo: r.period_to,
    paidOn: r.paid_on,
    ...figures(r),
  };
}

const CARRIED_OVER = 'CARRIED_OVER';

/** What a payout's row is, in words. */
function rowLabel(channel: FeeChannel, kind: EntryKind, code: string, amount: bigint): string {
  switch (kind) {
    case 'sale':
      return 'Sale';
    case 'refund':
      return 'Refund';
    case 'reserve':
      if (code === CARRIED_OVER) return 'Carried over from the payout before';
      return amount < 0n ? 'Reserve held back' : 'Reserve released';
    case 'fee':
    case 'other':
      return feeLabel(channel, code);
  }
}
