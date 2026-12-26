import { createHash, randomUUID } from 'node:crypto';
import {
  addDays,
  feeLabel,
  journalsOf,
  londonDate,
  monthEnd,
  isLeftOut,
  PNL_COST_LINES,
  PNL_INCOME_LINES,
  pnlTotals,
  rangeBefore,
  settlementOf,
  VAT_CLAIMABLE_LINES,
  VAT_NET_LINES,
  VAT_PAYABLE_LINES,
  vatDueOn,
  vatPeriodOf,
  vatPeriods,
  XERO_LINES,
  type CostBasis,
  type DayRange,
  type FeeChannel,
  type Journal,
  type JournalFigure,
  type PnlLine,
  type PnlRowsLine,
  type PnlTotals,
  type TenantContext,
  type VatCycle,
  type VatCycleHistory,
  type SettlementLine,
  type VatTotals,
  type XeroLine,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog } from './audit.ts';
import { holdsAds, pnlRows, SOLD, vatRows, type FigureScope } from './figure-rows.ts';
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
 * M17's figures in db-main (T-1702: VQ-1 to VQ-4, PL-1 to PL-3, XP-2, FIN-2, FIN-5, ADR-112 7 to 9):
 * VAT periods and settlement, filing, P&L and the finance settings. Every figure is a sum of
 * figure-rows.ts. A filed period is read from the figures it was filed with.
 */

export interface FigureRow {
  id: string;
  companyId: string;
  channelAccountId: string | null;
  source: {
    kind:
      | 'order'
      | 'refund'
      | 'expense'
      | 'payroll'
      | 'channel_fee'
      | 'channel_invoice'
      | 'transfer'
      | 'label'
      | 'ad_campaign';
    id: string;
  };
  reference: string | null;
  label: string;
  datedOn: string;
  /** Null unless it counts later than its own day (VQ-3). */
  countedOn: string | null;
  net: bigint;
  vat: bigint;
  amount: bigint;
  derived: boolean;
}

export interface FigureRows {
  items: FigureRow[];
  total: number;
  /** The figure: every row, not just this page. */
  sum: bigint;
}

export interface VatPeriodRow extends DayRange {
  companyId: string;
  dueOn: string;
  state: 'running' | 'open' | 'filed';
  filedAt: Date | null;
  filedByName: string | null;
  settlement: bigint;
}

export interface VatFigure {
  line: SettlementLine;
  rateBp: number | null;
  amount: bigint;
  derived: boolean;
}

export interface VatFigures extends VatTotals {
  figures: VatFigure[];
}

export interface VatChecks {
  undecidedFeeTypes: number;
  provisionalOrderLines: number;
  lateRows: number;
}

export interface VatSettlement extends VatFigures, DayRange {
  companyId: string;
  period: VatPeriodRow | null;
  figuresKey: string;
  fromFiling: boolean;
  accounts: ({ channelAccountId: string } & VatFigures)[];
  checks: VatChecks;
  history: {
    at: Date;
    action: 'filed' | 'unlocked';
    userName: string | null;
    reason: string | null;
    settlement: bigint;
  }[];
}

/** One period of the VAT report; `counted` is the part of it that was asked for. */
export interface VatPeriodFigures extends VatFigures {
  companyName: string;
  period: DayRange;
  counted: DayRange;
  state: VatPeriodRow['state'];
}

export interface PnlFigure {
  line: PnlLine;
  channelAccountId: string | null;
  category: { id: string; name: string } | null;
  /** Null: not connected yet. */
  amount: bigint | null;
  before: bigint | null;
}

export interface ProfitAndLoss extends DayRange {
  companyIds: string[];
  basis: CostBasis;
  before: DayRange | null;
  figures: PnlFigure[];
  totals: PnlTotals;
  totalsBefore: PnlTotals | null;
  transfersRemoved: bigint;
  stockPurchasesLeftOut: bigint;
  /** On the COGS basis (PL-2). */
  stockRechargesLeftOut: { income: bigint; expense: bigint };
  carrierInvoicesLeftOut: bigint;
  /** ADR-116 (11): the reports have this spend already. */
  adPayoutChargesLeftOut: bigint;
  adInvoicesLeftOut: bigint;
  linesWithoutCogs: number;
  /** Sold at a provisional VAT rate: what they owe can still change (PRF-5). */
  linesWithProvisionalVat: number;
}

export type VatAccounting = 'seller_accounts_for_vat' | 'marketplace_accounts_for_vat';

export interface ChannelVatRow {
  channelAccountId: string;
  companyId: string;
  accounting: VatAccounting;
  since: string | null;
  next: { accounting: VatAccounting; from: string } | null;
}

export interface FinanceSettings {
  costBasis: CostBasis;
  stockRecharge: boolean;
  xeroJournals: boolean;
}

export interface XeroAccountRows {
  lines: { line: XeroLine; code: string | null }[];
  categories: { id: string; name: string; code: string | null }[];
}

export interface XeroJournals {
  company: string;
  journals: Journal[];
  codes: XeroAccountRows;
}

interface Snapshot {
  figures: { line: SettlementLine; rate_bp: number | null; amount: number; derived: boolean }[];
  accounts: { id: string; figures: Snapshot['figures'] }[];
  checks: { undecided_fee_types: number; provisional_order_lines: number; late_rows: number };
}

const FOREVER: DayRange = { from: '0001-01-01', to: '9999-12-31' };
const DEFAULTS: FinanceSettings = { costBasis: 'cogs', stockRecharge: true, xeroJournals: false };

export class FinanceFigureRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- VAT periods (VQ-1, VQ-3) ----------------------------------------------------------------

  /** Newest first, from the first period with a figure to the one that runs now. */
  periods(
    ctx: TenantContext,
    companyId: string,
  ): Promise<{
    cycle: VatCycle;
    confirmed: boolean;
    vatNumber: string | null;
    items: VatPeriodRow[];
  }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const company = await readCompany(trx, ctx, companyId);
      const months = await settlementByMonth(trx, ctx, companyId);
      const filings = await activeFilings(trx, ctx, companyId);
      const first = [...months.keys()].sort()[0];
      const today = londonDate(this.#now());
      const all =
        first === undefined || first > today
          ? [vatPeriodOf(company.history, today)]
          : vatPeriods(company.history, first, today);
      const items = all.map((p) => {
        let settlement = 0n;
        for (const [month, amount] of months) {
          if (month >= p.from && month <= p.to) settlement += amount;
        }
        return period(companyId, p, settlement, filings, today);
      });
      return {
        cycle: company.history.current,
        confirmed: company.confirmed,
        vatNumber: company.vatNumber,
        items: items.reverse(),
      };
    });
  }

  /** VQ-1: a new cycle starts after the last filed period, so filed periods stay what they are. */
  confirmCycle(
    ctx: TenantContext,
    by: FinanceActor,
    companyId: string,
    cycle: VatCycle,
  ): Promise<{ appliesFrom: string }> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, companyId);
      await holdAlone(trx, companyId);
      const before = await readCompany(trx, bound, companyId);
      if (before.history.current !== cycle) {
        const filed = await lastFiledDay(trx, bound, companyId);
        await sql`
          DELETE FROM app.vat_cycles
           WHERE workspace_id = ${bound.workspaceId}::uuid AND company_id = ${companyId}::uuid
             AND until_day > ${filed ?? FOREVER.from}::date`.execute(trx);
        if (filed !== null) {
          await sql`
            INSERT INTO app.vat_cycles (workspace_id, company_id, until_day, cycle, created_at)
            VALUES (${bound.workspaceId}::uuid, ${companyId}::uuid, ${filed}::date,
                    ${cycleOn(before.history, filed)}, ${this.#now()})
            ON CONFLICT DO NOTHING`.execute(trx);
        }
      }
      await sql`
        UPDATE app.companies SET vat_period = ${cycle}, vat_cycle_confirmed_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${companyId}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'vat_cycle.confirmed',
        ...by,
        entityId: companyId,
        before: { cycle: before.history.current, confirmed: before.confirmed },
        after: { cycle, confirmed: true },
      });
      const { history } = await readCompany(trx, bound, companyId);
      const last = history.past.at(-1);
      if (last !== undefined) return { appliesFrom: addDays(last.until, 1) };
      const months = [...(await settlementByMonth(trx, bound, companyId)).keys()].sort();
      const today = londonDate(this.#now());
      const first = months[0] !== undefined && months[0] < today ? months[0] : today;
      return { appliesFrom: vatPeriodOf(history, first).from };
    });
  }

  // ---- Settlement (VQ-2, VQ-4) -----------------------------------------------------------------

  /** A filed period as it was filed; any other range as it is now. */
  settlement(ctx: TenantContext, companyId: string, range: DayRange): Promise<VatSettlement> {
    return withTenantTransaction(this.#db, ctx, (trx) =>
      this.#settlement(trx, ctx, companyId, range),
    );
  }

  /** XP-1 (2): a range cut at the ends of its periods, for each company. */
  vatByPeriod(
    ctx: TenantContext,
    filter: DayRange & { companyId?: string },
  ): Promise<VatPeriodFigures[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: companies } = await sql<{ id: string; name: string }>`
        SELECT id, trading_name AS name FROM app.companies
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND ${filter.companyId === undefined ? sql`true` : sql`id = ${filter.companyId}::uuid`}
         ORDER BY lower(trading_name), id`.execute(trx);
      if (filter.companyId !== undefined && companies.length === 0)
        throw new FinanceRefused('not_found');
      const today = londonDate(this.#now());
      const all: VatPeriodFigures[] = [];
      for (const { id, name } of companies) {
        const { history } = await readCompany(trx, ctx, id);
        const filings = await activeFilings(trx, ctx, id);
        for (const p of vatPeriods(history, filter.from, filter.to)) {
          const counted = {
            from: p.from < filter.from ? filter.from : p.from,
            to: p.to > filter.to ? filter.to : p.to,
          };
          const s = await this.#settlement(trx, ctx, id, counted);
          all.push({
            companyName: name,
            period: p,
            counted,
            state: period(id, p, s.settlement, filings, today).state,
            figures: s.figures,
            payable: s.payable,
            claimable: s.claimable,
            settlement: s.settlement,
          });
        }
      }
      return all;
    });
  }

  vatRows(
    ctx: TenantContext,
    companyId: string,
    filter: DayRange & { line: SettlementLine; rateBp?: number; channelAccountId?: string },
    page: PageSlice,
  ): Promise<FigureRows> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, companyId);
      const where = [sql`true`];
      if (filter.rateBp !== undefined) where.push(sql`r.rate_bp = ${filter.rateBp}`);
      if (filter.channelAccountId !== undefined)
        where.push(sql`r.channel_account_id = ${filter.channelAccountId}::uuid`);
      return rowsOf(trx, vatRows({ ctx, companyId, range: filter }, [filter.line]), where, page);
    });
  }

  /** VQ-3: freezes the figures the admin saw. Nothing in the period changes until it is unlocked. */
  file(
    ctx: TenantContext,
    by: FinanceActor,
    companyId: string,
    range: DayRange,
    figuresKey: string,
  ): Promise<VatSettlement> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, companyId);
      // Every write under way is in before the figures are read; no new one starts until this is.
      await holdAlone(trx, companyId);
      const now = await this.#settlement(trx, bound, companyId, range);
      if (now.period === null || now.period.state === 'running')
        throw new FinanceRefused('period_not_over');
      if (now.period.state === 'filed') throw new FinanceRefused('period_already_filed');
      if (now.figuresKey !== figuresKey) throw new FinanceRefused('figures_changed');
      const id = randomUUID();
      const at = this.#now();
      const userId = by.actor.kind === 'system' ? null : by.actor.userId;
      const written = await sql`
        INSERT INTO app.vat_filings (workspace_id, id, company_id, period_from, period_to, figures,
          figures_key, settlement_pence, filed_at, filed_by)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${companyId}::uuid, ${range.from}::date,
          ${range.to}::date, ${JSON.stringify(snapshotOf(now))}::jsonb, ${figuresKey},
          ${now.settlement}, ${at}, ${userId}::uuid) RETURNING id`.execute(trx);
      one(written.rows);
      await this.#audit.record(bound, {
        action: 'vat_quarter.locked',
        ...by,
        entityId: id,
        after: {
          company_id: companyId,
          period: `${range.from} to ${range.to}`,
          settlement_pence: Number(now.settlement),
        },
      });
      return this.#settlement(trx, bound, companyId, range);
    });
  }

  /** VQ-3: with a reason. Late rows stay in the period they went to. */
  unlock(
    ctx: TenantContext,
    by: FinanceActor,
    companyId: string,
    range: DayRange,
    reason: string,
  ): Promise<VatSettlement> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, companyId);
      await holdAlone(trx, companyId);
      const userId = by.actor.kind === 'system' ? null : by.actor.userId;
      const { rows } = await sql<{ id: string }>`
        UPDATE app.vat_filings
           SET unlocked_at = ${this.#now()}, unlocked_by = ${userId}::uuid, unlock_reason = ${reason}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND company_id = ${companyId}::uuid
           AND period_from = ${range.from}::date AND period_to = ${range.to}::date
           AND unlocked_at IS NULL
        RETURNING id`.execute(trx);
      const filing = rows[0];
      if (filing === undefined) throw new FinanceRefused('period_not_filed');
      await this.#audit.record(bound, {
        action: 'vat_quarter.unlocked',
        ...by,
        entityId: filing.id,
        after: { company_id: companyId, period: `${range.from} to ${range.to}` },
        reason,
      });
      return this.#settlement(trx, bound, companyId, range);
    });
  }

  async #settlement(
    trx: Trx,
    ctx: TenantContext,
    companyId: string,
    range: DayRange,
  ): Promise<VatSettlement> {
    const company = await readCompany(trx, ctx, companyId);
    const today = londonDate(this.#now());
    const own = vatPeriodOf(company.history, range.from);
    const exact = own.from === range.from && own.to === range.to;
    const filings = exact ? await activeFilings(trx, ctx, companyId) : [];
    const filing = filings.find((f) => f.from === range.from && f.to === range.to);
    const { asks, ...now } =
      filing === undefined
        ? await readFigures(trx, ctx, companyId, range)
        : { ...fromSnapshot(filing.figures), asks: '' };
    return {
      companyId,
      ...range,
      ...now,
      period: exact ? period(companyId, own, now.settlement, filings, today) : null,
      figuresKey: filing?.key ?? keyOf(companyId, range, now, asks),
      fromFiling: filing !== undefined,
      history: await filingHistory(trx, ctx, companyId, range),
    };
  }

  // ---- Profit and loss (PL-1 to PL-3) ----------------------------------------------------------

  /** Without a company: every company the user may see, with their transfers left out (PL-3). */
  profitAndLoss(
    ctx: TenantContext,
    filter: DayRange & { companyId?: string; compare?: boolean },
  ): Promise<ProfitAndLoss> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const { costBasis: basis } = await readSettings(trx, ctx);
      const range = { from: filter.from, to: filter.to };
      const scope: FigureScope = { ctx, companyId: filter.companyId, range };
      const now = await readPnl(trx, scope, basis);
      const before = filter.compare === true ? rangeBefore(range) : null;
      const then =
        before === null ? undefined : await readPnl(trx, { ...scope, range: before }, basis);
      const figures = compared(now.figures, then?.figures);
      const { rows: companies } = await sql<{ id: string }>`
        SELECT id FROM app.companies c
         WHERE c.workspace_id = ${ctx.workspaceId}::uuid
           AND ${filter.companyId === undefined ? sql`true` : sql`c.id = ${filter.companyId}::uuid`}
         ORDER BY c.created_at, c.id`.execute(trx);
      return {
        ...range,
        companyIds: companies.map((c) => c.id),
        basis,
        before,
        figures,
        totals: pnlTotals(now.figures),
        totalsBefore: then === undefined ? null : pnlTotals(then.figures),
        transfersRemoved: filter.companyId === undefined ? await removed(trx, range, basis) : 0n,
        ...now.leftOut,
        ...(await unfinishedLines(trx, scope, basis)),
      };
    });
  }

  pnlRows(
    ctx: TenantContext,
    filter: DayRange & {
      companyId?: string;
      line: PnlRowsLine;
      channelAccountId?: string;
      categoryId?: string;
    },
    page: PageSlice,
  ): Promise<FigureRows> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const { costBasis } = await readSettings(trx, ctx);
      // Not in the P&L on the purchases basis. Stock purchases always have their rows (PL-2).
      if (filter.line === 'cogs' && costBasis === 'purchases')
        return { items: [], total: 0, sum: 0n };
      const where = [sql`true`];
      if (filter.channelAccountId !== undefined)
        where.push(sql`r.channel_account_id = ${filter.channelAccountId}::uuid`);
      if (filter.categoryId !== undefined)
        where.push(sql`r.category_id = ${filter.categoryId}::uuid`);
      const scope = { ctx, companyId: filter.companyId, range: filter, basis: costBasis };
      return rowsOf(trx, pnlRows(scope, [filter.line]), where, page);
    });
  }

  /**
   * ICT-5: what each other company sold in the month, at cost: the purchasing company's stock. Less
   * what was put back in stock in that month.
   */
  stockSold(ctx: TenantContext, month: DayRange): Promise<{ companyId: string; cogs: bigint }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ company_id: string; cogs: string }>`
        SELECT r.company_id, sum(r.amount)::text AS cogs
          FROM ${pnlRows({ ctx, companyId: undefined, range: month, basis: 'cogs' }, ['cogs'])}
         GROUP BY r.company_id ORDER BY r.company_id`.execute(trx);
      return rows.map((r) => ({ companyId: r.company_id, cogs: BigInt(r.cogs) }));
    });
  }

  // ---- Settings (PL-2, ICT-5, XP-2, FIN-5) -----------------------------------------------------

  settings(ctx: TenantContext): Promise<FinanceSettings & { channelVat: ChannelVatRow[] }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => ({
      ...(await readSettings(trx, ctx)),
      channelVat: await readChannelVat(trx, ctx, londonDate(this.#now())),
    }));
  }

  updateSettings(
    ctx: TenantContext,
    by: FinanceActor,
    patch: Partial<FinanceSettings>,
  ): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      // The first change makes the row; two at once then wait for each other.
      await sql`
        INSERT INTO app.finance_settings (workspace_id, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${this.#now()}) ON CONFLICT DO NOTHING`.execute(trx);
      const before = await readSettings(trx, bound, sql`FOR UPDATE`);
      const after = { ...before, ...patch };
      await sql`
        UPDATE app.finance_settings
           SET cost_basis = ${after.costBasis}, stock_recharge_suggestions = ${after.stockRecharge},
               xero_journals = ${after.xeroJournals}, updated_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid`.execute(trx);
      const audited = (s: FinanceSettings) => ({
        cost_basis: s.costBasis,
        stock_recharge_suggestions: s.stockRecharge,
        xero_journals: s.xeroJournals,
      });
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await this.#audit.record(bound, {
          action: 'finance_settings.changed',
          ...by,
          entityId: bound.workspaceId,
          before: audited(before),
          after: audited(after),
        });
      }
    });
  }

  /** FIN-5: from a day on; what was set for that day or later goes. */
  setChannelVat(
    ctx: TenantContext,
    by: FinanceActor,
    channelAccountId: string,
    input: { accounting: VatAccounting; from: string },
  ): Promise<ChannelVatRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      // NO KEY: the channel sync holds the finance lock while its rows' foreign keys look at this one.
      const { rows } = await sql<{ company_id: string }>`
        SELECT company_id FROM app.channel_accounts
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${channelAccountId}::uuid
           AND provider IN ('amazon', 'ebay', 'website') FOR NO KEY UPDATE`.execute(trx);
      const companyId = rows[0]?.company_id;
      if (companyId === undefined) throw new FinanceRefused('not_found');
      await holdAlone(trx, companyId);
      const filed = await lastFiledDay(trx, bound, companyId);
      if (filed !== null && input.from <= filed) throw new FinanceRefused('period_filed');
      const today = londonDate(this.#now());
      const find = async () =>
        (await readChannelVat(trx, bound, today)).find(
          (r) => r.channelAccountId === channelAccountId,
        );
      const values = (r: ChannelVatRow | undefined) => ({
        accounting: r?.accounting ?? 'seller_accounts_for_vat',
        since: r?.since ?? null,
        next: r?.next == null ? null : `${r.next.accounting} from ${r.next.from}`,
      });
      const before = await find();
      await sql`
        DELETE FROM app.channel_vat_settings
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
           AND from_day >= ${input.from}::date`.execute(trx);
      const { rows: held } = await sql<{ accounting: VatAccounting }>`
        SELECT accounting FROM app.channel_vat_settings
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
         ORDER BY from_day DESC LIMIT 1`.execute(trx);
      if ((held[0]?.accounting ?? 'seller_accounts_for_vat') !== input.accounting) {
        await sql`
          INSERT INTO app.channel_vat_settings
                 (workspace_id, channel_account_id, from_day, accounting, created_at)
          VALUES (${bound.workspaceId}::uuid, ${channelAccountId}::uuid, ${input.from}::date,
                  ${input.accounting}, ${this.#now()})`.execute(trx);
      }
      const after = await find();
      await this.#audit.record(bound, {
        action: 'channel_vat.set',
        ...by,
        entityId: channelAccountId,
        before: values(before),
        after: values(after),
      });
      return (
        after ?? {
          channelAccountId,
          companyId,
          accounting: input.accounting,
          since: null,
          next: null,
        }
      );
    });
  }

  // ---- Xero (XP-2) -------------------------------------------------------------------------------

  xeroAccounts(ctx: TenantContext, companyId: string): Promise<XeroAccountRows> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, companyId);
      return readXeroAccounts(trx, ctx, companyId);
    });
  }

  /** Changes the codes it names; null takes one away. */
  updateXeroAccounts(
    ctx: TenantContext,
    by: FinanceActor,
    companyId: string,
    patch: {
      lines: readonly { line: XeroLine; code: string | null }[];
      categories: readonly { id: string; code: string | null }[];
    },
  ): Promise<XeroAccountRows> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, companyId);
      const before = await readXeroAccounts(trx, bound, companyId);
      const known = new Set(before.categories.map((c) => c.id));
      if (patch.categories.some((c) => !known.has(c.id))) throw new FinanceRefused('not_found');
      const wanted = [
        ...patch.lines.map((l) => ({ line: l.line, category: null, code: l.code })),
        ...patch.categories.map((c) => ({ line: null, category: c.id, code: c.code })),
      ];
      for (const w of wanted) {
        await (
          w.code === null
            ? sql`
              DELETE FROM app.xero_accounts
               WHERE workspace_id = ${bound.workspaceId}::uuid AND company_id = ${companyId}::uuid
                 AND line IS NOT DISTINCT FROM ${w.line}
                 AND category_id IS NOT DISTINCT FROM ${w.category}::uuid`
            : sql`
              INSERT INTO app.xero_accounts
                     (workspace_id, id, company_id, line, category_id, code, updated_at)
              VALUES (${bound.workspaceId}::uuid, ${randomUUID()}::uuid, ${companyId}::uuid,
                      ${w.line}, ${w.category}::uuid, ${w.code}, ${this.#now()})
              ON CONFLICT ON CONSTRAINT xero_accounts_one
                DO UPDATE SET code = excluded.code, updated_at = excluded.updated_at`
        ).execute(trx);
      }
      const after = await readXeroAccounts(trx, bound, companyId);
      const codes = (a: XeroAccountRows) =>
        [
          ...a.lines.map((l) => [l.line, l.code] as const),
          ...a.categories.map((c) => [c.name, c.code] as const),
        ].flatMap(([name, code]) => (code === null ? [] : [`${name}: ${code}`]));
      const [was, is] = [codes(before), codes(after)];
      if (was.join('\n') !== is.join('\n')) {
        await this.#audit.record(bound, {
          action: 'xero_accounts.changed',
          ...by,
          entityId: companyId,
          // Only what changed: one value of the audit log holds a short list.
          before: { codes: was.filter((c) => !is.includes(c)).slice(0, 50) },
          after: { codes: is.filter((c) => !was.includes(c)).slice(0, 50) },
        });
      }
      return after;
    });
  }

  /** XP-2: the P&L's own rows as journals, per month and subject, with the VAT behind them. */
  journals(ctx: TenantContext, companyId: string, range: DayRange): Promise<XeroJournals> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, companyId);
      const { costBasis, xeroJournals } = await readSettings(trx, ctx);
      if (!xeroJournals) throw new FinanceRefused('xero_off');
      const { rows } = await sql<{
        month: string;
        line: PnlRowsLine;
        account: string | null;
        category_id: string | null;
        category: string | null;
        net: string;
        vat: string;
        reverse_charge: string;
      }>`
        SELECT to_char(r.dated_on, 'YYYY-MM') AS month, r.line, a.display_name AS account,
               c.id AS category_id, c.name AS category, sum(r.net)::text AS net,
               sum(r.vat)::text AS vat, sum(r.reverse_charge)::text AS reverse_charge
          FROM ${pnlRows({ ctx, companyId, range, basis: costBasis })}
          LEFT JOIN app.channel_accounts a ON a.workspace_id = ${ctx.workspaceId}::uuid
            AND a.id = r.channel_account_id AND r.line IN ('sales', 'refunds')
          LEFT JOIN app.expense_categories c
            ON c.workspace_id = ${ctx.workspaceId}::uuid AND c.id = r.category_id
         GROUP BY 1, r.line, a.id, a.display_name, c.id, c.name
         ORDER BY 1, r.line, a.display_name, c.name, a.id, c.id`.execute(trx);
      const figures: JournalFigure[] = rows
        .filter((r) => costBasis === 'cogs' || r.line !== 'cogs')
        .map((r) => ({
          month: r.month,
          line: r.line,
          account: r.account,
          category:
            r.category_id === null ? null : { id: r.category_id, name: r.category ?? 'Expenses' },
          net: BigInt(r.net),
          vat: BigInt(r.vat),
          reverseCharge: BigInt(r.reverse_charge),
        }));
      const { rows: companies } = await sql<{ trading_name: string }>`
        SELECT trading_name FROM app.companies
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${companyId}::uuid`.execute(trx);
      return {
        company: one(companies).trading_name,
        journals: journalsOf(figures, range, costBasis),
        codes: await readXeroAccounts(trx, ctx, companyId),
      };
    });
  }
}

// ---- VAT -----------------------------------------------------------------------------------------

/** Filing, unlocking and a new cycle wait for every finance write under way, and stop new ones. */
async function holdAlone(trx: Trx, companyId: string): Promise<void> {
  await sql`SELECT app.finance_lock(${companyId}::uuid)`.execute(trx);
}

async function readCompany(
  trx: Trx,
  ctx: TenantContext,
  id: string,
): Promise<{ history: VatCycleHistory; confirmed: boolean; vatNumber: string | null }> {
  const { rows } = await sql<{ cycle: VatCycle; confirmed: boolean; vat_number: string | null }>`
    SELECT vat_period AS cycle, vat_cycle_confirmed_at IS NOT NULL AS confirmed, vat_number
      FROM app.companies
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
  const company = rows[0];
  if (company === undefined) throw new FinanceRefused('not_found');
  const { rows: past } = await sql<{ until: string; cycle: VatCycle }>`
    SELECT until_day::text AS until, cycle FROM app.vat_cycles
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND company_id = ${id}::uuid
     ORDER BY until_day`.execute(trx);
  return {
    history: { past, current: company.cycle },
    confirmed: company.confirmed,
    vatNumber: company.vat_number,
  };
}

const cycleOn = (history: VatCycleHistory, day: string): VatCycle =>
  history.past.find((p) => day <= p.until)?.cycle ?? history.current;

interface Filing extends DayRange {
  figures: Snapshot;
  key: string;
  settlement: bigint;
  filedAt: Date;
  filedByName: string | null;
}

/** The filings that hold now. */
async function activeFilings(trx: Trx, ctx: TenantContext, companyId: string): Promise<Filing[]> {
  const { rows } = await sql<{
    from: string;
    to: string;
    figures: Snapshot;
    figures_key: string;
    settlement_pence: string;
    filed_at: Date;
    name: string | null;
  }>`
    SELECT f.period_from::text AS "from", f.period_to::text AS "to", f.figures, f.figures_key,
           f.settlement_pence, f.filed_at, u.name
      FROM app.vat_filings f LEFT JOIN app.users u ON u.id = f.filed_by
     WHERE f.workspace_id = ${ctx.workspaceId}::uuid AND f.company_id = ${companyId}::uuid
       AND f.unlocked_at IS NULL`.execute(trx);
  return rows.map((r) => ({
    from: r.from,
    to: r.to,
    figures: r.figures,
    key: r.figures_key,
    settlement: BigInt(r.settlement_pence),
    filedAt: r.filed_at,
    filedByName: r.name,
  }));
}

async function lastFiledDay(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
): Promise<string | null> {
  const { rows } = await sql<{ day: string | null }>`
    SELECT max(period_to)::text AS day FROM app.vat_filings
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND company_id = ${companyId}::uuid
       AND unlocked_at IS NULL`.execute(trx);
  return rows[0]?.day ?? null;
}

async function filingHistory(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
  range: DayRange,
): Promise<VatSettlement['history']> {
  const { rows } = await sql<{
    at: Date;
    action: 'filed' | 'unlocked';
    name: string | null;
    reason: string | null;
    settlement_pence: string;
  }>`
    SELECT e.at, e.action, u.name, e.reason, f.settlement_pence
      FROM app.vat_filings f
      CROSS JOIN LATERAL (VALUES (f.filed_at, 'filed', f.filed_by, NULL, 1),
                                 (f.unlocked_at, 'unlocked', f.unlocked_by, f.unlock_reason, 2))
        AS e (at, action, user_id, reason, step)
      LEFT JOIN app.users u ON u.id = e.user_id
     WHERE f.workspace_id = ${ctx.workspaceId}::uuid AND f.company_id = ${companyId}::uuid
       AND f.period_from = ${range.from}::date AND f.period_to = ${range.to}::date
       AND e.at IS NOT NULL
     ORDER BY f.filed_at DESC, f.unlocked_at DESC NULLS FIRST, e.step DESC`.execute(trx);
  return rows.map((r) => ({
    at: r.at,
    action: r.action,
    userName: r.name,
    reason: r.reason,
    settlement: BigInt(r.settlement_pence),
  }));
}

function period(
  companyId: string,
  range: DayRange,
  settlement: bigint,
  filings: readonly Filing[],
  today: string,
): VatPeriodRow {
  const filing = filings.find((f) => f.from === range.from && f.to === range.to);
  const over = range.to < today;
  return {
    companyId,
    ...range,
    dueOn: vatDueOn(range.to),
    state: filing !== undefined ? 'filed' : over ? 'open' : 'running',
    filedAt: filing?.filedAt ?? null,
    filedByName: filing?.filedByName ?? null,
    settlement: filing?.settlement ?? settlement,
  };
}

/** Per first day of a month with a row, the settlement of its rows; a period is whole months. */
async function settlementByMonth(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
): Promise<Map<string, bigint>> {
  const { rows } = await sql<{ month: string; amount: string }>`
    SELECT date_trunc('month', r.counted_on)::date::text AS month,
           sum(CASE WHEN r.line = ANY (${[...VAT_PAYABLE_LINES]}::text[]) THEN r.amount
                    WHEN r.line = ANY (${[...VAT_CLAIMABLE_LINES]}::text[]) THEN -r.amount
                    ELSE 0 END)::text AS amount
      FROM ${vatRows({ ctx, companyId, range: FOREVER })} GROUP BY 1`.execute(trx);
  return new Map(rows.map((r) => [r.month, BigInt(r.amount)]));
}

type Figures = VatFigures & Pick<VatSettlement, 'accounts' | 'checks'>;
/** `asks` stands for which fee types and order lines the checks count. */
type OpenFigures = Figures & { asks: string };

async function readFigures(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
  range: DayRange,
): Promise<OpenFigures> {
  // One statement: the company's figures and the accounts' always belong together.
  const { rows } = await sql<{
    line: SettlementLine;
    rate_bp: string | null;
    account_id: string | null;
    account: string | null;
    amount: string;
    derived: boolean;
    late: string;
  }>`
    SELECT r.line, r.rate_bp, r.channel_account_id AS account_id, a.display_name AS account,
           sum(r.amount)::text AS amount, bool_or(r.derived) AS derived,
           (count(*) FILTER (WHERE r.counted_on <> r.dated_on
                               AND r.line <> 'reverse_charge_input_vat'
                               AND r.line <> 'channel_invoices_vat'))::text AS late
      FROM ${vatRows({ ctx, companyId, range })}
      LEFT JOIN app.channel_accounts a
        ON a.workspace_id = ${ctx.workspaceId}::uuid AND a.id = r.channel_account_id
     GROUP BY r.line, r.rate_bp, r.channel_account_id, a.display_name`.execute(trx);
  const all = rows.map((r) => ({
    line: r.line,
    rateBp: r.rate_bp === null ? null : Number(r.rate_bp),
    amount: BigInt(r.amount),
    derived: r.derived,
    accountId: r.account_id,
    name: r.account ?? '',
    late: Number(r.late),
  }));
  const accounts = [...new Map(all.map((r) => [r.accountId, r.name]))]
    .filter((a): a is [string, string] => a[0] !== null)
    .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
  const { asks, ...checks } = await readChecks(trx, ctx, companyId, range);
  return {
    ...figuresOf(all, true),
    accounts: accounts.map(([id]) => ({
      channelAccountId: id,
      ...figuresOf(
        all.filter((r) => r.accountId === id),
        false,
      ),
    })),
    checks: { ...checks, lateRows: all.reduce((sum, r) => sum + r.late, 0) },
    asks,
  };
}

const ORDER: readonly SettlementLine[] = [
  ...VAT_PAYABLE_LINES,
  ...VAT_CLAIMABLE_LINES,
  ...VAT_NET_LINES,
];
/** VQ-2: always shown, also at nothing. */
const RATES = [2_000, 500] as const;

/** Summed per line, and per rate for sales. `whole`: every line of VQ-2, also those at 0. */
function figuresOf(rows: readonly VatFigure[], whole: boolean): VatFigures {
  const sums = new Map<string, VatFigure>();
  const add = (f: VatFigure) => {
    const key = `${f.line}:${String(f.rateBp)}`;
    const had = sums.get(key);
    sums.set(key, {
      line: f.line,
      rateBp: f.rateBp,
      amount: (had?.amount ?? 0n) + f.amount,
      derived: f.derived || had?.derived === true,
    });
  };
  if (whole) {
    for (const line of ORDER) {
      for (const rateBp of line === 'sales_vat' ? RATES : [null]) {
        add({ line, rateBp, amount: 0n, derived: false });
      }
    }
  }
  for (const r of rows) add(r);
  const figures = [...sums.values()].sort(
    (a, b) => ORDER.indexOf(a.line) - ORDER.indexOf(b.line) || (b.rateBp ?? 0) - (a.rateBp ?? 0),
  );
  return { figures, ...settlementOf(figures) };
}

async function readChecks(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
  range: DayRange,
): Promise<Omit<VatChecks, 'lateRows'> & { asks: string }> {
  const { rows } = await sql<{ types: string; lines: string; asks: string }>`
    SELECT t.n::text AS types, p.n::text AS lines, concat_ws(':', t.ids, p.ids) AS asks
      FROM (SELECT count(DISTINCT e.fee_type_id) AS n,
                   md5(string_agg(DISTINCT e.fee_type_id::text, ',' ORDER BY e.fee_type_id::text)) AS ids
              FROM app.channel_entries e
             WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.company_id = ${companyId}::uuid
               AND e.kind = 'fee' AND e.vat_source = 'undecided'
               AND e.period_date BETWEEN ${range.from}::date AND ${range.to}::date) t,
           (SELECT count(*) AS n, md5(string_agg(l.id::text, ',' ORDER BY l.id)) AS ids
              FROM app.orders o
              JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
             WHERE o.workspace_id = ${ctx.workspaceId}::uuid AND o.company_id = ${companyId}::uuid
               AND ${SOLD} AND l.vat_type IS NULL
               AND EXISTS (SELECT 1 FROM app.vat_ledger v
                            WHERE v.workspace_id = o.workspace_id AND v.order_id = o.id
                              AND v.refund_id IS NULL
                              AND v.period_date BETWEEN ${range.from}::date AND ${range.to}::date)
           ) p`.execute(trx);
  const row = one(rows);
  return {
    undecidedFeeTypes: Number(row.types),
    provisionalOrderLines: Number(row.lines),
    asks: row.asks,
  };
}

/**
 * Stands for all the admin sees before filing (ADR-120): every figure, and every check with what it
 * counts. Something new to look at gives another key, also when no amount changed.
 */
function keyOf(companyId: string, range: DayRange, now: Figures, asks: string): string {
  const { figures, accounts, checks } = snapshotOf(now);
  return createHash('sha256')
    .update(JSON.stringify([companyId, range.from, range.to, figures, accounts, checks, asks]))
    .digest('hex');
}

function snapshotOf(now: Figures): Snapshot {
  const plain = (figures: readonly VatFigure[]) =>
    figures.map((f) => ({
      line: f.line,
      rate_bp: f.rateBp,
      amount: Number(f.amount),
      derived: f.derived,
    }));
  return {
    figures: plain(now.figures),
    accounts: now.accounts.map((a) => ({ id: a.channelAccountId, figures: plain(a.figures) })),
    checks: {
      undecided_fee_types: now.checks.undecidedFeeTypes,
      provisional_order_lines: now.checks.provisionalOrderLines,
      late_rows: now.checks.lateRows,
    },
  };
}

function fromSnapshot(s: Snapshot): Figures {
  const back = (figures: Snapshot['figures']): VatFigures => {
    const all = figures.map((f) => ({
      line: f.line,
      rateBp: f.rate_bp,
      amount: BigInt(f.amount),
      derived: f.derived,
    }));
    return { figures: all, ...settlementOf(all) };
  };
  return {
    ...back(s.figures),
    accounts: s.accounts.map((a) => ({ channelAccountId: a.id, ...back(a.figures) })),
    checks: {
      undecidedFeeTypes: s.checks.undecided_fee_types,
      provisionalOrderLines: s.checks.provisional_order_lines,
      lateRows: s.checks.late_rows,
    },
  };
}

// ---- Profit and loss -----------------------------------------------------------------------------

type PnlNow = Omit<PnlFigure, 'before'> & { name: string };

async function readPnl(
  trx: Trx,
  scope: FigureScope,
  basis: CostBasis,
): Promise<{
  figures: PnlNow[];
  leftOut: Pick<
    ProfitAndLoss,
    | 'stockPurchasesLeftOut'
    | 'stockRechargesLeftOut'
    | 'carrierInvoicesLeftOut'
    | 'adPayoutChargesLeftOut'
    | 'adInvoicesLeftOut'
  >;
}> {
  const { rows } = await sql<{
    line: PnlRowsLine;
    account_id: string | null;
    account: string | null;
    category_id: string | null;
    category: string | null;
    amount: string;
  }>`
    SELECT r.line, a.id AS account_id, a.display_name AS account, c.id AS category_id,
           c.name AS category, sum(r.amount)::text AS amount
      FROM ${pnlRows({ ...scope, basis })}
      LEFT JOIN app.channel_accounts a ON a.workspace_id = ${scope.ctx.workspaceId}::uuid
        AND a.id = r.channel_account_id AND r.line IN ('sales', 'refunds')
      LEFT JOIN app.expense_categories c ON c.workspace_id = ${scope.ctx.workspaceId}::uuid
        AND c.id = r.category_id AND r.line = 'expenses'
     GROUP BY r.line, a.id, a.display_name, c.id, c.name`.execute(trx);
  const otherBasis: PnlLine = basis === 'cogs' ? 'stock_purchases' : 'cogs';
  const found = rows.map((r) => ({
    line: r.line,
    channelAccountId: r.account_id,
    category: r.category_id === null ? null : { id: r.category_id, name: r.category ?? '' },
    amount: BigInt(r.amount),
    name: r.account ?? r.category ?? '',
  }));
  const sumOf = (line: PnlRowsLine) =>
    found.reduce((sum, f) => (f.line === line ? sum + f.amount : sum), 0n);
  const ads = await holdsAds(trx, scope);
  // One figure each, also at nothing.
  const single: PnlLine[] = [
    'transfer_income',
    basis === 'cogs' ? 'cogs' : 'stock_purchases',
    'channel_fees',
    ...(ads ? (['ad_spend'] as const) : []),
    'labels',
    'payroll',
    'transfer_expense',
  ];
  const figures: PnlNow[] = [
    ...found.flatMap(({ line, ...f }) =>
      line === otherBasis || isLeftOut(line) ? [] : [{ line, ...f }],
    ),
    // Not connected is not 0.
    ...(ads
      ? []
      : [
          {
            line: 'ad_spend' as const,
            channelAccountId: null,
            category: null,
            amount: null,
            name: '',
          },
        ]),
    ...single
      .filter((line) => found.every((f) => f.line !== line))
      .map((line) => ({ line, channelAccountId: null, category: null, amount: 0n, name: '' })),
  ];
  return {
    figures,
    leftOut: {
      stockPurchasesLeftOut: basis === 'cogs' ? sumOf('stock_purchases') : 0n,
      stockRechargesLeftOut: {
        income: sumOf('stock_recharge_income'),
        expense: sumOf('stock_recharge_expense'),
      },
      carrierInvoicesLeftOut: sumOf('carrier_invoices'),
      adPayoutChargesLeftOut: sumOf('ad_payout_charges'),
      adInvoicesLeftOut: sumOf('ad_invoices'),
    },
  };
}

const PNL_ORDER: readonly PnlLine[] = [
  ...PNL_INCOME_LINES,
  ...PNL_COST_LINES,
  'expenses',
  'payroll',
  'transfer_expense',
];

/** The two ranges' figures side by side, in the P&L's order and then by name. */
function compared(now: readonly PnlNow[], then: readonly PnlNow[] | undefined): PnlFigure[] {
  const key = (f: PnlNow) => `${f.line}:${f.channelAccountId ?? f.category?.id ?? ''}`;
  const before = new Map((then ?? []).map((f) => [key(f), f]));
  const names = new Map([...before, ...now.map((f): [string, PnlNow] => [key(f), f])]);
  const current = new Map(now.map((f) => [key(f), f]));
  const amountOf = (f: PnlNow | undefined) => (f === undefined ? 0n : f.amount);
  return [...names]
    .sort(
      ([ka, a], [kb, b]) =>
        PNL_ORDER.indexOf(a.line) - PNL_ORDER.indexOf(b.line) ||
        a.name.localeCompare(b.name) ||
        ka.localeCompare(kb),
    )
    .map(([k, f]) => ({
      line: f.line,
      channelAccountId: f.channelAccountId,
      category: f.category,
      amount: amountOf(current.get(k)),
      before: then === undefined ? null : amountOf(before.get(k)),
    }));
}

/**
 * PL-3: the transfers whose two companies are both in the combined P&L. On the COGS basis a stock
 * recharge is in neither P&L to begin with (PL-2), so combining them removes none.
 */
async function removed(trx: Trx, range: DayRange, basis: CostBasis): Promise<bigint> {
  const { rows } = await sql<{ amount: string }>`
    SELECT coalesce(sum(t.net_pence), 0)::text AS amount
      FROM (SELECT t.transfer_id, t.net_pence
              FROM app.transfer_figures(${range.from}::date, ${range.to}::date) t
             WHERE t.type <> 'stock_recharge' OR ${basis === 'purchases'}
             GROUP BY t.transfer_id, t.net_pence HAVING count(*) = 2) t`.execute(trx);
  return BigInt(one(rows).amount);
}

/** The order lines sold whose figures are not final: without COGS, or at a provisional VAT rate. */
async function unfinishedLines(
  trx: Trx,
  { ctx, companyId, range }: FigureScope,
  basis: CostBasis,
): Promise<Pick<ProfitAndLoss, 'linesWithoutCogs' | 'linesWithProvisionalVat'>> {
  const { rows } = await sql<{ uncosted: string; unrated: string }>`
    SELECT (count(*) FILTER (WHERE l.cogs_pence IS NULL))::text AS uncosted,
           (count(*) FILTER (WHERE l.vat_type IS NULL))::text AS unrated
      FROM app.orders o
      JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
     WHERE o.workspace_id = ${ctx.workspaceId}::uuid
       AND ${companyId === undefined ? sql`true` : sql`o.company_id = ${companyId}::uuid`}
       AND o.tax_point_date BETWEEN ${range.from}::date AND ${range.to}::date
       AND ${SOLD} AND (l.cogs_pence IS NULL OR l.vat_type IS NULL)`.execute(trx);
  const { uncosted, unrated } = one(rows);
  return {
    linesWithoutCogs: basis === 'cogs' ? Number(uncosted) : 0,
    linesWithProvisionalVat: Number(unrated),
  };
}

// ---- The rows behind a figure (FIN-2) ------------------------------------------------------------

async function rowsOf(
  trx: Trx,
  from: RawBuilder<unknown>,
  where: readonly RawBuilder<unknown>[],
  page: PageSlice,
): Promise<FigureRows> {
  const all = sql.join(where, sql` AND `);
  const { rows } = await sql<{
    id: string;
    company_id: string;
    channel_account_id: string | null;
    kind: FigureRow['source']['kind'];
    source_id: string;
    reference: string | null;
    label: string;
    provider: FeeChannel | null;
    dated_on: string;
    counted_on: string;
    net: string;
    vat: string;
    amount: string;
    derived: boolean;
  }>`
    SELECT r.id, r.company_id, r.channel_account_id, r.kind, r.source_id, r.reference, r.label,
           r.provider, r.dated_on::text AS dated_on, r.counted_on::text AS counted_on,
           r.net::text AS net, r.vat::text AS vat, r.amount::text AS amount, r.derived
      FROM ${from} WHERE ${all}
     ORDER BY r.dated_on DESC, r.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
  const { rows: sums } = await sql<{ n: string; amount: string }>`
    SELECT count(*)::text AS n, coalesce(sum(r.amount), 0)::text AS amount
      FROM ${from} WHERE ${all}`.execute(trx);
  const sum = one(sums);
  return {
    items: rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      channelAccountId: r.channel_account_id,
      source: { kind: r.kind, id: r.source_id },
      reference: r.reference,
      label: r.provider === null ? r.label : feeLabel(r.provider, r.label),
      datedOn: r.dated_on,
      countedOn: r.counted_on === r.dated_on ? null : r.counted_on,
      net: BigInt(r.net),
      vat: BigInt(r.vat),
      amount: BigInt(r.amount),
      derived: r.derived,
    })),
    total: Number(sum.n),
    sum: BigInt(sum.amount),
  };
}

// ---- Settings ------------------------------------------------------------------------------------

async function readSettings(
  trx: Trx,
  ctx: TenantContext,
  suffix: RawBuilder<unknown> = sql``,
): Promise<FinanceSettings> {
  const { rows } = await sql<{
    cost_basis: CostBasis;
    stock_recharge_suggestions: boolean;
    xero_journals: boolean;
  }>`
    SELECT cost_basis, stock_recharge_suggestions, xero_journals FROM app.finance_settings
     WHERE workspace_id = ${ctx.workspaceId}::uuid ${suffix}`.execute(trx);
  const row = rows[0];
  return row === undefined
    ? DEFAULTS
    : {
        costBasis: row.cost_basis,
        stockRecharge: row.stock_recharge_suggestions,
        xeroJournals: row.xero_journals,
      };
}

/** The accounts that sell, of the companies the user may see, by name. */
async function readChannelVat(
  trx: Trx,
  ctx: TenantContext,
  today: string,
): Promise<ChannelVatRow[]> {
  const { rows } = await sql<{
    id: string;
    company_id: string;
    accounting: VatAccounting | null;
    since: string | null;
    next_accounting: VatAccounting | null;
    next_from: string | null;
  }>`
    SELECT a.id, a.company_id, now.accounting, now.from_day::text AS since,
           later.accounting AS next_accounting, later.from_day::text AS next_from
      FROM app.channel_accounts a
      LEFT JOIN LATERAL (
        SELECT s.accounting, s.from_day FROM app.channel_vat_settings s
         WHERE s.workspace_id = a.workspace_id AND s.channel_account_id = a.id
           AND s.from_day <= ${today}::date ORDER BY s.from_day DESC LIMIT 1) now ON true
      LEFT JOIN LATERAL (
        SELECT s.accounting, s.from_day FROM app.channel_vat_settings s
         WHERE s.workspace_id = a.workspace_id AND s.channel_account_id = a.id
           AND s.from_day > ${today}::date ORDER BY s.from_day LIMIT 1) later ON true
     WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.provider IN ('amazon', 'ebay', 'website')
       AND a.archived_at IS NULL
     ORDER BY a.display_name, a.id`.execute(trx);
  return rows.map((r) => ({
    channelAccountId: r.id,
    companyId: r.company_id,
    accounting: r.accounting ?? 'seller_accounts_for_vat',
    since: r.since,
    next:
      r.next_accounting === null || r.next_from === null
        ? null
        : { accounting: r.next_accounting, from: r.next_from },
  }));
}

/** Every line and every category an expense can have, with its code or none. */
async function readXeroAccounts(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
): Promise<XeroAccountRows> {
  const { rows } = await sql<{ line: XeroLine; code: string }>`
    SELECT line, code FROM app.xero_accounts
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND company_id = ${companyId}::uuid
       AND line IS NOT NULL`.execute(trx);
  const codes = new Map(rows.map((r) => [r.line, r.code]));
  const { rows: categories } = await sql<{ id: string; name: string; code: string | null }>`
    SELECT c.id, c.name, x.code FROM app.expense_categories c
      LEFT JOIN app.xero_accounts x ON x.workspace_id = c.workspace_id
        AND x.company_id = ${companyId}::uuid AND x.category_id = c.id
     WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.system_kind IS NULL
     ORDER BY c.name, c.id`.execute(trx);
  return { lines: XERO_LINES.map((line) => ({ line, code: codes.get(line) ?? null })), categories };
}

/** ICT-5: the whole month before the one of `today`. */
export function monthBefore(today: string): DayRange {
  const to = addDays(`${today.slice(0, 7)}-01`, -1);
  return { from: `${to.slice(0, 7)}-01`, to: monthEnd(to) };
}
