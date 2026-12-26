import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { ATTACHMENTS_ZIP_MAX_BYTES, pageOffset, pageResult } from '@omnibridge/contract';
import type { financeFigureRoutes } from '@omnibridge/contract';
import {
  addDays,
  ApiError,
  PNL_COST_LINES,
  PNL_INCOME_LINES,
  PNL_OVERHEAD_LINES,
  type PnlTotals,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AuditLog,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  ChannelVatRow,
  CompanyRepository,
  FigureRow,
  FigureRows,
  FinanceActor,
  FinanceFigureRepository,
  FinanceRepository,
  PayrollRepository,
  PnlFigure,
  TransferRepository,
  VatFigures,
  VatPeriodRow,
  VatSettlement,
  XeroAccountRows,
} from '@omnibridge/db';
import {
  zipSize,
  zipStream,
  ZIP_MAX_FILES,
  type FileStore,
  type ZipEntry,
} from '@omnibridge/files';
import type { Handlers } from './contract.ts';
import {
  attachmentName,
  csv,
  expenseTable,
  payoutTable,
  payrollTable,
  pnlTable,
  transferTable,
  vatTable,
  xeroTable,
  type Names,
  type Table,
} from './finance-reports.ts';
import { given, refused } from './finance.ts';

/*
 * M17 Finance II, the figures (T-1702, ADR-112): VAT periods, settlement and filing, P&L, the
 * accountant's files and the finance settings. Each request is one transaction, and company scope
 * is row-level security, as in M16. What a filed period refuses, the database refuses.
 */

export interface FinanceFigureOptions {
  figures: FinanceFigureRepository;
  channels: Pick<ChannelFinanceRepository, 'listPayouts'>;
  transfers: Pick<TransferRepository, 'register'>;
  finance: Pick<FinanceRepository, 'listExpenses' | 'listAttachments'>;
  payroll: Pick<PayrollRepository, 'listPayroll'>;
  companies: Pick<CompanyRepository, 'list'>;
  accounts: Pick<ChannelAccountRepository, 'list'>;
  files: Pick<FileStore, 'get'>;
  audit: Pick<AuditLog, 'record'>;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** Enough for years of one seller; a report is made in memory. */
const MAX_REPORT_ROWS = 50_000;

const period = (p: VatPeriodRow) => ({
  company_id: p.companyId,
  from: p.from,
  to: p.to,
  due_on: p.dueOn,
  state: p.state,
  filed_at: p.filedAt?.toISOString() ?? null,
  filed_by_name: p.filedByName,
  settlement_pence: Number(p.settlement),
});

const vatFigures = (v: VatFigures) => ({
  figures: v.figures.map((f) => ({
    line: f.line,
    rate_bp: f.rateBp,
    amount_pence: Number(f.amount),
    derived: f.derived,
  })),
  payable_pence: Number(v.payable),
  claimable_pence: Number(v.claimable),
  settlement_pence: Number(v.settlement),
});

const settlement = (s: VatSettlement) => ({
  company_id: s.companyId,
  from: s.from,
  to: s.to,
  ...vatFigures(s),
  period: s.period === null ? null : period(s.period),
  figures_key: s.figuresKey,
  from_filing: s.fromFiling,
  accounts: s.accounts.map((a) => ({ channel_account_id: a.channelAccountId, ...vatFigures(a) })),
  checks: {
    undecided_fee_types: s.checks.undecidedFeeTypes,
    provisional_order_lines: s.checks.provisionalOrderLines,
    late_rows: s.checks.lateRows,
  },
  history: s.history.map((h) => ({
    at: h.at.toISOString(),
    action: h.action,
    user_name: h.userName,
    reason: h.reason,
    settlement_pence: Number(h.settlement),
  })),
});

const figureRow = (r: FigureRow) => ({
  id: r.id,
  company_id: r.companyId,
  channel_account_id: r.channelAccountId,
  source: r.source,
  reference: r.reference,
  label: r.label,
  dated_on: r.datedOn,
  counted_on: r.countedOn,
  net_pence: Number(r.net),
  vat_pence: Number(r.vat),
  amount_pence: Number(r.amount),
  derived: r.derived,
});

const figureRows = async (rows: FigureRows, query: { page: number; limit: number }) => ({
  ...(await pageResult({
    items: rows.items.map(figureRow),
    page: query.page,
    limit: query.limit,
    countUpTo: () => Promise.resolve(rows.total),
  })),
  total_pence: Number(rows.sum),
});

const pnlFigure = (f: PnlFigure) => ({
  line: f.line,
  channel_account_id: f.channelAccountId,
  category: f.category,
  amount_pence: f.amount === null ? null : Number(f.amount),
  before_pence: f.before === null ? null : Number(f.before),
});

const pnlTotals = (t: PnlTotals) => ({
  income_pence: Number(t.income),
  cost_of_sales_pence: Number(t.costOfSales),
  gross_profit_pence: Number(t.grossProfit),
  overheads_pence: Number(t.overheads),
  net_profit_pence: Number(t.netProfit),
});

const xeroAccounts = (companyId: string, a: XeroAccountRows) => ({
  company_id: companyId,
  lines: a.lines,
  categories: a.categories.map((c) => ({ category_id: c.id, name: c.name, code: c.code })),
});

const channelVat = (c: ChannelVatRow) => ({
  channel_account_id: c.channelAccountId,
  company_id: c.companyId,
  accounting: c.accounting,
  since: c.since,
  next: c.next,
});

const tooMany = () =>
  new ApiError({
    status: 400,
    code: 'validation_failed',
    detail: 'Too many rows for one report. Choose a shorter range.',
    errors: [{ location: 'query', path: 'from', message: 'Choose a shorter range' }],
  });

export function financeFigureHandlers(
  options?: FinanceFigureOptions,
): Handlers<typeof financeFigureRoutes> {
  /** Without its options every route answers 404. */
  const unbuilt: Handlers<typeof financeFigureRoutes> = {
    listVatPeriods: notFound,
    confirmVatCycle: notFound,
    getVatSettlement: notFound,
    listVatRows: notFound,
    fileVatPeriod: notFound,
    unlockVatPeriod: notFound,
    getProfitAndLoss: notFound,
    listProfitAndLossRows: notFound,
    exportFinanceReport: notFound,
    exportExpenseAttachments: notFound,
    exportXeroJournals: notFound,
    getXeroAccounts: notFound,
    updateXeroAccounts: notFound,
    getFinanceSettings: notFound,
    updateFinanceSettings: notFound,
    setChannelVat: notFound,
  };
  if (options === undefined) return unbuilt;
  const { figures, channels, transfers, finance, payroll, companies, accounts, files, audit } =
    options;

  const by = (session: { userId: string }, request: { ip: string }): FinanceActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });

  const names = async (ctx: TenantContext): Promise<Names> => {
    const company = new Map((await companies.list(ctx)).map((c) => [c.id, c.tradingName]));
    const account = new Map(
      (await accounts.list(ctx)).map((a) => [a.id, { name: a.displayName, provider: a.provider }]),
    );
    return {
      company: (id) => company.get(id) ?? '',
      account: (id) => account.get(id) ?? { name: '', provider: '' },
    };
  };

  /** Every row of a list, or a request for a shorter range: a report never leaves rows out. */
  const every = { offset: 0, limit: MAX_REPORT_ROWS + 1 };
  const whole = <T>(rows: T[]): T[] => {
    if (rows.length > MAX_REPORT_ROWS) throw tooMany();
    return rows;
  };

  type Filter = { companyId?: string; from: string; to: string };
  const tables = {
    payouts: async (ctx: TenantContext, f: Filter, n: Names) =>
      payoutTable(whole((await channels.listPayouts(ctx, f, every)).items), n),
    vat: async (ctx: TenantContext, f: Filter) => vatTable(await figures.vatByPeriod(ctx, f)),
    expenses: async (ctx: TenantContext, f: Filter, n: Names) =>
      expenseTable(
        whole((await finance.listExpenses(ctx, f, every)).items),
        whole(await finance.listAttachments(ctx, f, every.limit)),
        n,
      ),
    // PAY-2: a month counts on its first day, as in the P&L.
    payroll: async (ctx: TenantContext, { companyId, from, to }: Filter, n: Names) => {
      const months = { fromMonth: monthFrom(from), toMonth: to.slice(0, 7) };
      const filter = { ...given({ companyId }), ...months };
      return payrollTable(whole((await payroll.listPayroll(ctx, filter, every)).items), n);
    },
    transfers: async (ctx: TenantContext, f: Filter, n: Names) =>
      transferTable(whole(await transfers.register(ctx, f, every.limit)), n),
    'profit-and-loss': async (ctx: TenantContext, f: Filter, n: Names) =>
      pnlTable(await figures.profitAndLoss(ctx, f), n),
  };

  /** Audited in the request's own transaction, then sent. */
  const sendCsv = async (
    ctx: TenantContext,
    actor: FinanceActor,
    kind: string,
    table: Table,
  ): Promise<{
    status: 200;
    body: { stream: Readable; contentType: string; sizeBytes: number };
  }> => {
    const bytes = csv(table);
    await exported(ctx, actor, kind, table.rows.length);
    return {
      status: 200,
      body: {
        stream: Readable.from([bytes]),
        contentType: 'text/csv; charset=utf-8',
        sizeBytes: bytes.length,
      },
    };
  };
  const exported = (ctx: TenantContext, actor: FinanceActor, kind: string, rows: number) =>
    audit.record(ctx, {
      action: 'export.created',
      ...actor,
      entityId: randomUUID(),
      after: { kind, row_count: rows },
    });

  return {
    listVatPeriods: async ({ tenant, params }) => {
      const p = await figures.periods(tenant, params.companyId).catch(refused);
      return {
        status: 200,
        body: {
          company_id: params.companyId,
          cycle: p.cycle,
          cycle_confirmed: p.confirmed,
          vat_number: p.vatNumber,
          items: p.items.map(period),
        },
      };
    },

    confirmVatCycle: async ({ tenant, session, request, params, body }) => {
      const { appliesFrom } = await figures
        .confirmCycle(tenant, by(session, request), params.companyId, body.cycle)
        .catch(refused);
      return {
        status: 200,
        body: { cycle: body.cycle, cycle_confirmed: true, applies_from: appliesFrom },
      };
    },

    getVatSettlement: async ({ tenant, params, query }) => ({
      status: 200,
      body: settlement(
        await figures
          .settlement(tenant, params.companyId, { from: query.from, to: query.to })
          .catch(refused),
      ),
    }),

    listVatRows: async ({ tenant, params, query }) => {
      const filter = {
        from: query.from,
        to: query.to,
        line: query.line,
        ...given({ rateBp: query.rate_bp, channelAccountId: query.channel_account_id }),
      };
      const page = { offset: pageOffset(query), limit: query.limit };
      const rows = await figures.vatRows(tenant, params.companyId, filter, page).catch(refused);
      return { status: 200, body: await figureRows(rows, query) };
    },

    fileVatPeriod: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: settlement(
        await figures
          .file(
            tenant,
            by(session, request),
            params.companyId,
            { from: body.from, to: body.to },
            body.figures_key,
          )
          .catch(refused),
      ),
    }),

    unlockVatPeriod: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: settlement(
        await figures
          .unlock(
            tenant,
            by(session, request),
            params.companyId,
            { from: body.from, to: body.to },
            body.reason,
          )
          .catch(refused),
      ),
    }),

    getProfitAndLoss: async ({ tenant, query }) => {
      const pnl = await figures
        .profitAndLoss(tenant, {
          from: query.from,
          to: query.to,
          compare: query.compare === 'true',
          ...given({ companyId: query.company_id }),
        })
        .catch(refused);
      const of = (lines: readonly string[]) =>
        pnl.figures.filter((f) => lines.includes(f.line)).map(pnlFigure);
      return {
        status: 200,
        body: {
          company_ids: pnl.companyIds,
          basis: pnl.basis,
          from: pnl.from,
          to: pnl.to,
          before: pnl.before,
          income: of(PNL_INCOME_LINES),
          cost_of_sales: of(PNL_COST_LINES),
          overheads: of(PNL_OVERHEAD_LINES),
          totals: pnlTotals(pnl.totals),
          totals_before: pnl.totalsBefore === null ? null : pnlTotals(pnl.totalsBefore),
          transfers_removed_pence: Number(pnl.transfersRemoved),
          stock_purchases_left_out_pence: Number(pnl.stockPurchasesLeftOut),
          stock_recharges_left_out: {
            income_pence: Number(pnl.stockRechargesLeftOut.income),
            expense_pence: Number(pnl.stockRechargesLeftOut.expense),
          },
          carrier_invoices_left_out_pence: Number(pnl.carrierInvoicesLeftOut),
          ad_payout_charges_left_out_pence: Number(pnl.adPayoutChargesLeftOut),
          ad_invoices_left_out_pence: Number(pnl.adInvoicesLeftOut),
          lines_without_cogs: pnl.linesWithoutCogs,
          // Counted from T-1705 on.
          lines_with_provisional_vat: 0,
        },
      };
    },

    listProfitAndLossRows: async ({ tenant, query }) => {
      const filter = {
        from: query.from,
        to: query.to,
        line: query.line,
        ...given({
          companyId: query.company_id,
          channelAccountId: query.channel_account_id,
          categoryId: query.category_id,
        }),
      };
      const page = { offset: pageOffset(query), limit: query.limit };
      const rows = await figures.pnlRows(tenant, filter, page).catch(refused);
      return { status: 200, body: await figureRows(rows, query) };
    },

    exportFinanceReport: async ({ tenant, session, request, params, query }) => {
      const filter = {
        from: query.from,
        to: query.to,
        ...given({ companyId: query.company_id }),
      };
      const table = await tables[params.report](tenant, filter, await names(tenant)).catch(refused);
      return sendCsv(
        tenant,
        by(session, request),
        `finance_${params.report.replaceAll('-', '_')}`,
        table,
      );
    },

    exportExpenseAttachments: async ({ tenant, session, request, query }) => {
      const filter = {
        from: query.from,
        to: query.to,
        ...given({ companyId: query.company_id }),
      };
      const clean = (
        await finance.listAttachments(tenant, filter, ZIP_MAX_FILES + 1).catch(refused)
      ).filter((f) => f.state === 'clean');
      if (clean.length === 0) throw new ApiError({ status: 404, code: 'not_found' });
      // Read while the answer is sent, after this request's transaction: the same scope, unbound.
      const scope: TenantContext = {
        workspaceId: tenant.workspaceId,
        companyIds: [...tenant.companyIds],
      };
      const entries: ZipEntry[] = clean.map((f) => ({
        name: attachmentName(f),
        sizeBytes: f.sizeBytes,
        day: f.invoiceDate,
        read: async () => (await files.get(scope, f.fileId)).stream,
      }));
      const sizeBytes = zipSize(entries);
      if (sizeBytes > ATTACHMENTS_ZIP_MAX_BYTES || entries.length > ZIP_MAX_FILES) {
        throw new ApiError({
          status: 413,
          code: 'payload_too_large',
          detail: 'These files are more than 200 MB together. Choose a shorter range.',
        });
      }
      await exported(tenant, by(session, request), 'finance_expense_attachments', entries.length);
      return {
        status: 200,
        body: { stream: zipStream(entries), contentType: 'application/zip', sizeBytes },
      };
    },

    exportXeroJournals: async ({ tenant, session, request, params, query }) => {
      const range = { from: query.from, to: query.to };
      const table = xeroTable(
        await figures.journals(tenant, params.companyId, range).catch(refused),
      );
      if ('missing' in table) {
        throw new ApiError({
          status: 422,
          code: 'account_codes_missing',
          detail: `Set the account code for: ${table.missing.join(', ')}.`,
        });
      }
      return sendCsv(tenant, by(session, request), 'finance_xero_journals', table);
    },

    getXeroAccounts: async ({ tenant, params }) => ({
      status: 200,
      body: xeroAccounts(
        params.companyId,
        await figures.xeroAccounts(tenant, params.companyId).catch(refused),
      ),
    }),

    updateXeroAccounts: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: xeroAccounts(
        params.companyId,
        await figures
          .updateXeroAccounts(tenant, by(session, request), params.companyId, {
            lines: body.lines ?? [],
            categories: (body.categories ?? []).map((c) => ({ id: c.category_id, code: c.code })),
          })
          .catch(refused),
      ),
    }),

    getFinanceSettings: async ({ tenant }) => ({ status: 200, body: await settingsBody(tenant) }),

    updateFinanceSettings: async ({ tenant, session, request, body }) => {
      await figures
        .updateSettings(
          tenant,
          by(session, request),
          given({
            costBasis: body.cost_basis,
            stockRecharge: body.stock_recharge_suggestions,
            xeroJournals: body.xero_journals,
          }),
        )
        .catch(refused);
      return { status: 200, body: await settingsBody(tenant) };
    },

    setChannelVat: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: channelVat(
        await figures
          .setChannelVat(tenant, by(session, request), params.accountId, body)
          .catch(refused),
      ),
    }),
  };

  async function settingsBody(ctx: TenantContext) {
    const s = await figures.settings(ctx);
    return {
      cost_basis: s.costBasis,
      stock_recharge_suggestions: s.stockRecharge,
      xero_journals: s.xeroJournals,
      channel_vat: s.channelVat.map(channelVat),
    };
  }
}

/** The first month that starts in a range from this day on. */
const monthFrom = (from: string) =>
  from.endsWith('-01') ? from.slice(0, 7) : addDays(`${from.slice(0, 7)}-01`, 31).slice(0, 7);
