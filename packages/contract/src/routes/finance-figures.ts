import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { FINANCE_REASON_MIN } from './finance.ts';
import { VatPeriod as VatCycle } from './tenancy.ts';

/*
 * M17 Finance II, the figures (T-1702, ADR-112): VAT periods and settlement, P&L, the accountant's
 * reports and the finance settings (VQ-1 to VQ-4, PL-1 to PL-3, XP-1, XP-2, FIN-2, FIN-5, ICT-5).
 *
 * - Money is integer pence, signed. Dates are London days, both ends inclusive.
 * - FIN-2: every figure has a `line`. The rows route with the same line, dates and filters gives the
 *   rows behind it, and their total is the figure.
 * - No `company_id` means combined: the user's permitted companies only.
 * - EBAY-11: a channel account's income is a plain accounting line. Nothing here ranks accounts or
 *   channels, or gives a share or a percentage across them.
 */

const financeTab = {
  auth: 'session',
  tab: 'finance',
  adminOnly: false,
  companyScoped: true,
} as const;
const financeAdmin = { ...financeTab, adminOnly: true } as const;

const At = z.iso.datetime();
const Day = z.iso.date();
const SignedPence = z.number().int();
const BasisPoints = z.number().int().min(0).max(10_000);
const Reason = z.string().trim().min(FINANCE_REASON_MIN).max(500);
const Bool = z.enum(['true', 'false']);

/** The longest range one report or P&L covers. */
export const FINANCE_RANGE_MAX_DAYS = 731;

const range = { from: Day, to: Day };
const DAY_MS = 86_400_000;
const inOrder = (r: { from: string; to: string }) => r.from <= r.to;
const notTooLong = (r: { from: string; to: string }) =>
  (Date.parse(r.to) - Date.parse(r.from)) / DAY_MS < FINANCE_RANGE_MAX_DAYS;
/** Call it last: a refined object cannot be extended. */
const ranged = <T extends z.ZodRawShape & typeof range>(shape: z.ZodObject<T>) =>
  shape
    .refine((r) => inOrder(r as { from: string; to: string }), {
      message: 'must not be before `from`',
      path: ['to'],
    })
    .refine((r) => notTooLong(r as { from: string; to: string }), {
      message: `must be at most ${String(FINANCE_RANGE_MAX_DAYS)} days`,
      path: ['to'],
    });

// ---- The rows behind a figure (FIN-2) ----------------------------------------------------------

/** One row behind a figure. `source` says which page shows the record. */
export const FigureRowSchema = z
  .object({
    id: z.string(),
    company_id: z.uuid(),
    channel_account_id: z.uuid().nullable(),
    source: z.object({
      kind: z.enum([
        'order',
        'refund',
        'expense',
        'payroll',
        'channel_fee',
        'channel_invoice',
        'transfer',
        'label',
        /** A day of a campaign's spend (AD-6); `id` is the campaign. */
        'ad_campaign',
      ]),
      id: z.uuid(),
    }),
    /** An order or invoice number, a transfer's reference; never a person's name. */
    reference: z.string().nullable(),
    label: z.string(),
    /** The day it belongs to. */
    dated_on: Day,
    /** VQ-3: the day it counts from when its own period was filed already. Label it as late. */
    counted_on: Day.nullable(),
    net_pence: SignedPence,
    vat_pence: SignedPence,
    /** What it adds to the figure. */
    amount_pence: SignedPence,
    /** FEE-2: worked out from the fee type, not given by the channel. */
    derived: z.boolean(),
  })
  .meta({ id: 'FigureRow' });

const FigureRows = pagedOf(FigureRowSchema).extend({
  /** The figure itself: every row, not just this page. */
  total_pence: SignedPence,
});

// ---- VAT periods (VQ-1, VQ-3) ------------------------------------------------------------------

/** A period is named by its company and first day. */
export const VatPeriodSchema = z
  .object({
    company_id: z.uuid(),
    ...range,
    /** When the return and the payment are due: 1 month and 7 days after `to`. */
    due_on: Day,
    /** `running`: not over yet. `open`: over, not filed. */
    state: z.enum(['running', 'open', 'filed']),
    filed_at: At.nullable(),
    /** Null for a user who is gone. */
    filed_by_name: z.string().nullable(),
    /** Positive: owed to HMRC. Negative: a repayment. */
    settlement_pence: SignedPence,
  })
  .meta({ id: 'VatPeriod' });

/**
 * VQ-1: `cycle_confirmed` is false until an admin confirms the cycle from the company's HMRC
 * account: highlight it. Newest period first, from the first one with a figure.
 */
export const listVatPeriods = defineRoute({
  id: 'listVatPeriods',
  method: 'GET',
  path: '/finance/vat/companies/:companyId/periods',
  summary: 'A company’s VAT cycle and periods',
  params: z.object({ companyId: z.uuid() }),
  responses: {
    200: z
      .object({
        company_id: z.uuid(),
        cycle: VatCycle,
        cycle_confirmed: z.boolean(),
        vat_number: z.string().nullable(),
        items: z.array(VatPeriodSchema),
      })
      .meta({ id: 'VatPeriods' }),
  },
  ...financeTab,
});

/**
 * VQ-1: confirms the cycle, changed or not. A new one applies after the last filed period only, so
 * filed periods stay as they are. Audited.
 */
export const confirmVatCycle = defineRoute({
  id: 'confirmVatCycle',
  method: 'PUT',
  path: '/finance/vat/companies/:companyId/cycle',
  summary: 'Confirm or change a company’s VAT cycle',
  params: z.object({ companyId: z.uuid() }),
  body: z.object({ cycle: VatCycle }).strict(),
  responses: {
    200: z.object({
      cycle: VatCycle,
      cycle_confirmed: z.literal(true),
      /** The first day of the new cycle. */
      applies_from: Day,
    }),
  },
  ...financeAdmin,
});

// ---- Settlement (VQ-2, VQ-4) -------------------------------------------------------------------

/** VQ-2's lines. The first two groups add up; `sales_net_*` are shown and never added. */
export const VAT_PAYABLE_LINES = [
  'sales_vat',
  'refunds_vat',
  'transfers_output_vat',
  'reverse_charge_output_vat',
] as const;
export const VAT_CLAIMABLE_LINES = [
  'expenses_vat',
  'fees_vat',
  'channel_invoices_vat',
  'transfers_input_vat',
  'reverse_charge_input_vat',
] as const;
export const VAT_NET_LINES = [
  'sales_net_zero',
  'sales_net_no_vat',
  /** FIN-5: sales whose VAT the marketplace accounts for. */
  'sales_net_marketplace',
] as const;
export const VatLineSchema = z
  .enum([...VAT_PAYABLE_LINES, ...VAT_CLAIMABLE_LINES, ...VAT_NET_LINES])
  .meta({ id: 'VatLine' });

export const VatFigureSchema = z
  .object({
    line: VatLineSchema,
    /** `sales_vat` has one figure per rate (20%, 5%); null on every other line. */
    rate_bp: BasisPoints.nullable(),
    /** `refunds_vat` is negative, so each side is a plain sum. */
    amount_pence: SignedPence,
    /** Some of it is Derived (FEE-2). */
    derived: z.boolean(),
  })
  .meta({ id: 'VatFigure' });

const settlement = {
  figures: z.array(VatFigureSchema),
  payable_pence: SignedPence,
  claimable_pence: SignedPence,
  /** payable - claimable. Positive: owed to HMRC. */
  settlement_pence: SignedPence,
};

const FiguresKey = z.string().regex(/^[0-9a-f]{64}$/);

export const VatSettlementSchema = z
  .object({
    company_id: z.uuid(),
    ...range,
    ...settlement,
    /** The period these dates are, exactly. Null for any other range, which cannot be filed. */
    period: VatPeriodSchema.nullable(),
    /**
     * Stands for all the figures and checks here: another figure, or something else to look at (a new
     * undecided fee type, a line at a provisional rate, a late row), another key. Send it back to file.
     */
    figures_key: FiguresKey,
    /** True: the figures as they were filed. False: worked out now. */
    from_filing: z.boolean(),
    /**
     * VQ-4: one per channel account with a figure, by name. What belongs to no account (expenses,
     * transfers) is in the company's figures only.
     */
    accounts: z.array(z.object({ channel_account_id: z.uuid(), ...settlement })),
    /** What to look at before filing. */
    checks: z.object({
      /** Fee types that claim no VAT because nobody decided (FEE-2). */
      undecided_fee_types: z.number().int().min(0),
      /** Order lines whose VAT rate is not known yet, so a stand-in rate counts. */
      provisional_order_lines: z.number().int().min(0),
      /** Rows of an earlier, filed period that count here (VQ-3). */
      late_rows: z.number().int().min(0),
    }),
    /** Every filing and unlocking of this period, newest first. */
    history: z.array(
      z.object({
        at: At,
        action: z.enum(['filed', 'unlocked']),
        user_name: z.string().nullable(),
        reason: z.string().nullable(),
        settlement_pence: SignedPence,
      }),
    ),
  })
  .meta({ id: 'VatSettlement' });

export const getVatSettlement = defineRoute({
  id: 'getVatSettlement',
  method: 'GET',
  path: '/finance/vat/companies/:companyId/settlement',
  summary: 'A company’s VAT settlement for a period or a range',
  params: z.object({ companyId: z.uuid() }),
  query: ranged(z.object(range)),
  responses: { 200: VatSettlementSchema },
  ...financeTab,
});

export const listVatRows = defineRoute({
  id: 'listVatRows',
  method: 'GET',
  path: '/finance/vat/companies/:companyId/rows',
  summary: 'The rows behind one line of a VAT settlement',
  params: z.object({ companyId: z.uuid() }),
  query: ranged(
    pageQuery.extend({
      ...range,
      line: VatLineSchema,
      /** With `sales_vat`: one rate. */
      rate_bp: z.coerce.number().pipe(BasisPoints).optional(),
      channel_account_id: z.uuid().optional(),
    }),
  ),
  responses: { 200: FigureRows },
  ...financeTab,
});

const PeriodBody = { ...range };

/**
 * VQ-3: files a period that is over: its figures are frozen and nothing in it changes any more.
 * `figures_key` is the one of the settlement the admin saw: 409 `figures_changed` when any figure or
 * check is another one by now, also when every amount is the same (show the new settlement and ask
 * again). 409 `conflict` when it is not over or filed already.
 */
export const fileVatPeriod = defineRoute({
  id: 'fileVatPeriod',
  method: 'POST',
  path: '/finance/vat/companies/:companyId/file',
  summary: 'Mark a VAT period filed',
  params: z.object({ companyId: z.uuid() }),
  body: z
    .object({ ...PeriodBody, figures_key: FiguresKey })
    .strict()
    .meta({ id: 'VatPeriodFiling' }),
  responses: { 200: VatSettlementSchema },
  ...financeAdmin,
});

/** VQ-3: opens a filed period again. Late rows that went to a later period stay there. */
export const unlockVatPeriod = defineRoute({
  id: 'unlockVatPeriod',
  method: 'POST',
  path: '/finance/vat/companies/:companyId/unlock',
  summary: 'Unlock a filed VAT period, with a reason',
  params: z.object({ companyId: z.uuid() }),
  body: z
    .object({ ...PeriodBody, reason: Reason })
    .strict()
    .meta({ id: 'VatPeriodUnlock' }),
  responses: { 200: VatSettlementSchema },
  ...financeAdmin,
});

// ---- Profit and loss (PL-1 to PL-3) ------------------------------------------------------------

export const PnlLineSchema = z
  .enum([
    // Income
    'sales',
    'refunds',
    'transfer_income',
    // Cost of sales
    'cogs',
    'stock_purchases',
    'channel_fees',
    'ad_spend',
    'labels',
    // Overheads
    'expenses',
    'payroll',
    'transfer_expense',
  ])
  .meta({ id: 'PnlLine' });

/** ADR-115: what a P&L leaves out has rows too, so the amount left out can be opened (FIN-2). */
export const PNL_LEFT_OUT_LINES = [
  'stock_recharge_income',
  'stock_recharge_expense',
  'carrier_invoices',
  'ad_payout_charges',
  'ad_invoices',
] as const;
export const PnlRowsLineSchema = z
  .enum([...PnlLineSchema.options, ...PNL_LEFT_OUT_LINES])
  .meta({ id: 'PnlRowsLine' });

export const PnlFigureSchema = z
  .object({
    line: PnlLineSchema,
    /** `sales` and `refunds` have one figure per channel account. */
    channel_account_id: z.uuid().nullable(),
    /** `expenses` has one figure per category. */
    category: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    /**
     * Without the VAT that is owed or claimed back. Income is positive and refunds negative; a cost
     * is positive. Null: not connected yet (ad spend until M19): say so, never 0.
     */
    amount_pence: SignedPence.nullable(),
    /** The same figure in the range before. Null when not asked for, or not connected. */
    before_pence: SignedPence.nullable(),
  })
  .meta({ id: 'PnlFigure' });

const pnlTotals = z
  .object({
    income_pence: SignedPence,
    cost_of_sales_pence: SignedPence,
    /** income - cost of sales */
    gross_profit_pence: SignedPence,
    overheads_pence: SignedPence,
    /** gross profit - overheads */
    net_profit_pence: SignedPence,
  })
  .meta({ id: 'PnlTotals' });

/** PL-2: product cost from the items sold (`cogs`), or from stock purchases (`purchases`). */
export const CostBasisSchema = z.enum(['cogs', 'purchases']).meta({ id: 'CostBasis' });

export const ProfitAndLossSchema = z
  .object({
    /** The companies in it. More than one: combined. */
    company_ids: z.array(z.uuid()),
    basis: CostBasisSchema,
    ...range,
    /** The range before, of the same length: whole months before whole months. */
    before: z.object(range).nullable(),
    income: z.array(PnlFigureSchema),
    cost_of_sales: z.array(PnlFigureSchema),
    overheads: z.array(PnlFigureSchema),
    totals: pnlTotals,
    totals_before: pnlTotals.nullable(),
    /** PL-3: what the companies charged each other, left out on both sides when combined. */
    transfers_removed_pence: SignedPence,
    /** PL-2: on the COGS basis these are not in the P&L. Their rows are the Purchases report. */
    stock_purchases_left_out_pence: SignedPence,
    /**
     * PL-2: on the COGS basis a stock recharge is a stock purchase, so neither side is in the P&L.
     * Both are 0 on the purchases basis. Such a recharge is not in `transfers_removed_pence`, as
     * neither company's P&L had it. Rows: `stock_recharge_income`, `stock_recharge_expense`.
     */
    stock_recharges_left_out: z.object({
      income_pence: SignedPence,
      expense_pence: SignedPence,
    }),
    /**
     * On both bases: the net of expenses marked as the carrier's invoice (`carrier_invoice`), as the
     * price of each label is in `labels`. Rows: `carrier_invoices`.
     */
    carrier_invoices_left_out_pence: SignedPence,
    /**
     * ADR-116 (11): the ad spend of a day counts once. From the first day OmniBridge holds an Ads
     * account's reports, `ad_spend` comes from them, and these two are left out: the ad charges in
     * the linked Amazon account's payouts, and expenses marked as Amazon's invoice for the adverts
     * (`ad_invoice`). Their VAT is claimed as always. Rows: `ad_payout_charges`, `ad_invoices`.
     */
    ad_payout_charges_left_out_pence: SignedPence,
    ad_invoices_left_out_pence: SignedPence,
    /** Order lines sold without a COGS on that day: their cost counts as 0. */
    lines_without_cogs: z.number().int().min(0),
    /**
     * PRF-5: order lines whose VAT rate is not known yet, so a stand-in rate counts: `sales` and
     * the profit can still change. The settlement calls them `provisional_order_lines`.
     */
    lines_with_provisional_vat: z.number().int().min(0),
  })
  .meta({ id: 'ProfitAndLoss' });

export const getProfitAndLoss = defineRoute({
  id: 'getProfitAndLoss',
  method: 'GET',
  path: '/finance/profit-and-loss',
  summary: 'Profit and loss of one company, or combined',
  query: ranged(
    z.object({ company_id: z.uuid().optional(), ...range, compare: Bool.default('false') }),
  ),
  responses: { 200: ProfitAndLossSchema },
  ...financeTab,
});

export const listProfitAndLossRows = defineRoute({
  id: 'listProfitAndLossRows',
  method: 'GET',
  path: '/finance/profit-and-loss/rows',
  summary: 'The rows behind one line of a P&L',
  query: ranged(
    pageQuery.extend({
      company_id: z.uuid().optional(),
      ...range,
      line: PnlRowsLineSchema,
      channel_account_id: z.uuid().optional(),
      category_id: z.uuid().optional(),
    }),
  ),
  responses: { 200: FigureRows },
  ...financeTab,
});

// ---- Reports for the accountant (XP-1, XP-2) ---------------------------------------------------

export const FinanceReportSchema = z
  .enum(['payouts', 'vat', 'expenses', 'payroll', 'transfers', 'profit-and-loss'])
  .meta({ id: 'FinanceReport' });

/** XP-1: one CSV. For a VAT period, send its first and last day. Audited. */
export const exportFinanceReport = defineRoute({
  id: 'exportFinanceReport',
  method: 'GET',
  path: '/finance/reports/:report',
  summary: 'One of the six reports for the accountant (CSV)',
  params: z.object({ report: FinanceReportSchema }),
  query: ranged(z.object({ company_id: z.uuid().optional(), ...range })),
  responses: { 200: FileDownloadSchema },
  ...financeTab,
});

/** Files in one ZIP, together. */
export const ATTACHMENTS_ZIP_MAX_BYTES = 200 * 1024 * 1024;

/**
 * XP-1 (3): the files of the expenses register, under the names the register gives them. Only
 * files that passed their scan. 413 above 200 MB: choose a shorter range. 404 without a file.
 */
export const exportExpenseAttachments = defineRoute({
  id: 'exportExpenseAttachments',
  method: 'GET',
  path: '/finance/expense-attachments',
  summary: 'The attachments of the expenses register (ZIP)',
  query: ranged(z.object({ company_id: z.uuid().optional(), ...range })),
  responses: { 200: FileDownloadSchema },
  ...financeTab,
});

/**
 * XP-2: manual journals for one company; debits equal credits in each. 409 `conflict` while they
 * are off in the settings, 422 `account_codes_missing` while a line in use has no code.
 */
export const exportXeroJournals = defineRoute({
  id: 'exportXeroJournals',
  method: 'GET',
  path: '/finance/xero/companies/:companyId/journals',
  summary: 'Xero manual journals (CSV)',
  params: z.object({ companyId: z.uuid() }),
  query: ranged(z.object(range)),
  responses: { 200: FileDownloadSchema },
  ...financeTab,
});

/** The lines of the journals that need an account code, besides one per expense category. */
export const XeroLineSchema = z
  .enum([
    'sales',
    'refunds',
    'channel_fees',
    'ad_spend',
    'cogs',
    'stock',
    'labels',
    'payroll',
    'transfer_income',
    'transfer_expense',
    'vat_output',
    'vat_input',
    'channel_clearing',
    'creditors',
    'payroll_clearing',
    'transfer_clearing',
  ])
  .meta({ id: 'XeroLine' });

const AccountCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9.-]{1,10}$/, 'must be 1 to 10 letters, digits, dots or hyphens');

export const XeroAccountsSchema = z
  .object({
    company_id: z.uuid(),
    lines: z.array(z.object({ line: XeroLineSchema, code: z.string().nullable() })),
    categories: z.array(
      z.object({ category_id: z.uuid(), name: z.string(), code: z.string().nullable() }),
    ),
  })
  .meta({ id: 'XeroAccounts' });

export const getXeroAccounts = defineRoute({
  id: 'getXeroAccounts',
  method: 'GET',
  path: '/finance/xero/companies/:companyId/accounts',
  summary: 'A company’s Xero account codes',
  params: z.object({ companyId: z.uuid() }),
  responses: { 200: XeroAccountsSchema },
  ...financeTab,
});

/** Changes the codes it names and leaves the others. Null takes a code away. Audited. */
export const updateXeroAccounts = defineRoute({
  id: 'updateXeroAccounts',
  method: 'PATCH',
  path: '/finance/xero/companies/:companyId/accounts',
  summary: 'Set a company’s Xero account codes',
  params: z.object({ companyId: z.uuid() }),
  body: z
    .object({
      lines: z
        .array(z.object({ line: XeroLineSchema, code: AccountCode.nullable() }).strict())
        .max(50)
        .optional(),
      categories: z
        .array(z.object({ category_id: z.uuid(), code: AccountCode.nullable() }).strict())
        .max(500)
        .optional(),
    })
    .strict()
    .meta({ id: 'XeroAccountsUpdate' }),
  responses: { 200: XeroAccountsSchema },
  ...financeAdmin,
});

// ---- Settings (PL-2, ICT-5, XP-2, FIN-5) -------------------------------------------------------

/** FIN-5: who accounts for the VAT on an account's sales. */
export const VatAccountingSchema = z
  .enum(['seller_accounts_for_vat', 'marketplace_accounts_for_vat'])
  .meta({ id: 'VatAccounting' });

export const ChannelVatSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    accounting: VatAccountingSchema,
    /** The first day of `accounting`. Null: it has always been so. */
    since: Day.nullable(),
    /** A change that starts later, if one is set. */
    next: z.object({ accounting: VatAccountingSchema, from: Day }).nullable(),
  })
  .meta({ id: 'ChannelVat' });

export const FinanceSettingsSchema = z
  .object({
    cost_basis: CostBasisSchema,
    /** ICT-5: a draft transfer each month for stock another company bought. */
    stock_recharge_suggestions: z.boolean(),
    xero_journals: z.boolean(),
    /** The accounts of the user's companies. */
    channel_vat: z.array(ChannelVatSchema),
  })
  .meta({ id: 'FinanceSettings' });

export const getFinanceSettings = defineRoute({
  id: 'getFinanceSettings',
  method: 'GET',
  path: '/finance/settings',
  summary: 'Finance settings',
  responses: { 200: FinanceSettingsSchema },
  ...financeTab,
});

/** For the whole workspace. A P&L changes with `cost_basis` at once, also for the past. Audited. */
export const updateFinanceSettings = defineRoute({
  id: 'updateFinanceSettings',
  method: 'PATCH',
  path: '/finance/settings',
  summary: 'Change finance settings',
  body: z
    .object({
      cost_basis: CostBasisSchema.optional(),
      stock_recharge_suggestions: z.boolean().optional(),
      xero_journals: z.boolean().optional(),
    })
    .strict()
    .meta({ id: 'FinanceSettingsUpdate' }),
  responses: { 200: FinanceSettingsSchema },
  ...financeAdmin,
});

/** FIN-5: from a day on. 409 `period_filed` when that day is in a filed period. Audited. */
export const setChannelVat = defineRoute({
  id: 'setChannelVat',
  method: 'PUT',
  path: '/finance/settings/channel-vat/:accountId',
  summary: 'Set who accounts for the VAT on a channel account’s sales',
  params: z.object({ accountId: z.uuid() }),
  body: z.object({ accounting: VatAccountingSchema, from: Day }).strict(),
  responses: { 200: ChannelVatSchema },
  ...financeAdmin,
});

export const financeFigureRoutes = [
  listVatPeriods,
  confirmVatCycle,
  getVatSettlement,
  listVatRows,
  fileVatPeriod,
  unlockVatPeriod,
  getProfitAndLoss,
  listProfitAndLossRows,
  exportFinanceReport,
  exportExpenseAttachments,
  exportXeroJournals,
  getXeroAccounts,
  updateXeroAccounts,
  getFinanceSettings,
  updateFinanceSettings,
  setChannelVat,
] as const;
