import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { FINANCE_REASON_MIN, FinanceHistoryEntrySchema } from './finance.ts';

/*
 * M17 Finance II, the sources (T-1701, ADR-112): channel fees, their VAT treatment, payouts and
 * transfers between companies (FEE-1 to FEE-4, ICT-1 to ICT-4).
 *
 * - Money is integer pence. A signed amount can be negative; each field says what its sign means.
 * - Combined means the user's permitted companies only. A transfer needs both of its companies.
 * - No row here holds a buyer's name, a memo or bank details (FIN-4).
 * - No route ranks, shares out or compares one channel with another (EBAY-11).
 * - 409 `period_filed`: the date is in a VAT period that is filed (VQ-3).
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
const AnyPence = z.number().int().min(-1_000_000_000).max(1_000_000_000);
const Pence = z.number().int().min(0).max(1_000_000_000);
/** A sum over several amounts. */
const PenceTotal = z.number().int().min(0);
/** Can be negative: money the other way. */
const SignedPence = z.number().int();
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');
const Bool = z.enum(['true', 'false']);
const Reason = z.string().trim().min(FINANCE_REASON_MIN).max(500);
const Provider = z.enum(['amazon', 'ebay']);

/** The order a row belongs to. `id` is null when OmniBridge does not hold that order: no link. */
export const FinanceOrderRefSchema = z
  .object({ id: z.uuid().nullable(), order_ref: z.string() })
  .meta({ id: 'FinanceOrderRef' });

// ---- Where the figures come from ---------------------------------------------------------------

/**
 * How far the reading of one account's fees and payouts is.
 * - `not_ready`: OmniBridge itself is not set up for it yet (eBay's signing key). Nothing a user
 *   can do.
 * - `reconnect`: the account must be connected again.
 */
export const FinanceSourceSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    provider: Provider,
    state: z.enum(['reading_history', 'working', 'failing', 'reconnect', 'not_ready']),
    /** The first day whose fees and payouts are here. Null until the first read ends. */
    history_from: Day.nullable(),
    last_read_at: At.nullable(),
  })
  .meta({ id: 'FinanceSource' });

/** The Amazon and eBay accounts. A website has no fees or payouts. Read every 6 hours. */
export const listFinanceSources = defineRoute({
  id: 'listFinanceSources',
  method: 'GET',
  path: '/finance/sources',
  summary: 'How far each account’s fees and payouts are read',
  query: z.object({ company_id: z.uuid().optional() }),
  responses: { 200: z.object({ items: z.array(FinanceSourceSchema) }) },
  ...financeTab,
});

// ---- Fees (FEE-1 to FEE-3) ---------------------------------------------------------------------

/**
 * FEE-2, FEE-3: `uk_vat` holds 20% UK VAT that can be claimed back; `reverse_charge` counts as
 * output and as equal input VAT, net zero; `no_vat` has none.
 */
export const FeeTreatmentSchema = z
  .enum(['uk_vat', 'reverse_charge', 'no_vat'])
  .meta({ id: 'FeeTreatment' });

/**
 * Where a fee's VAT comes from: the `channel` gave it, it is `derived` from the fee type (say
 * "Derived"), or the type is `undecided` and claims no VAT.
 */
export const FeeVatSourceSchema = z
  .enum(['channel', 'derived', 'undecided'])
  .meta({ id: 'FeeVatSource' });

const feeType = {
  provider: Provider,
  /** The channel's own word for it. */
  code: z.string(),
  /** Ours, or the channel's word made readable when the type is new. */
  label: z.string(),
};

export const ChannelFeeSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    channel_account_id: z.uuid(),
    fee_type: z.object({ id: z.uuid(), ...feeType }),
    /** The channel's transaction ID. */
    transaction_ref: z.string(),
    order: FinanceOrderRefSchema.nullable(),
    /** The London day the channel charged it. */
    charged_on: Day,
    /**
     * VQ-3: the day it counts from for VAT, when that is later than `charged_on` because the
     * period was filed already. Null: it counts on `charged_on`.
     */
    counted_on: Day.nullable(),
    treatment: FeeTreatmentSchema.nullable(),
    vat_source: FeeVatSourceSchema,
    /** A cost is positive; a fee the channel gave back is negative. gross = net + vat. */
    net_pence: SignedPence,
    vat_pence: SignedPence,
    gross_pence: SignedPence,
    /** FEE-3: the VAT that is both owed and claimed. Never part of `vat_pence` or the gross. */
    reverse_charge_vat_pence: SignedPence,
  })
  .meta({ id: 'ChannelFee' });

const FeeTotalsSchema = z
  .object({
    net_pence: SignedPence,
    vat_pence: SignedPence,
    gross_pence: SignedPence,
    reverse_charge_vat_pence: SignedPence,
  })
  .meta({ id: 'ChannelFeeTotals' });

/** `from` and `to` are London days on `charged_on`, inclusive. Newest first. */
export const listChannelFees = defineRoute({
  id: 'listChannelFees',
  method: 'GET',
  path: '/finance/fees',
  summary: 'Channel fees with their VAT',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    channel_account_id: z.uuid().optional(),
    fee_type_id: z.uuid().optional(),
    order_id: z.uuid().optional(),
    vat_source: FeeVatSourceSchema.optional(),
    from: Day.optional(),
    to: Day.optional(),
  }),
  responses: {
    /** FIN-2: the totals of every matching row, not just this page. */
    200: pagedOf(ChannelFeeSchema).extend({ totals: FeeTotalsSchema }),
  },
  ...financeTab,
});

/** One fee type of a channel. The whole workspace shares its treatment. */
export const FeeTypeSchema = z
  .object({
    id: z.uuid(),
    ...feeType,
    /** Null: nobody decided yet. Its fees claim no VAT until an admin does (FEE-2). */
    treatment: FeeTreatmentSchema.nullable(),
    /** Whether the channel's amount has the VAT in it. Only for `uk_vat`, else null. */
    amount_includes_vat: z.boolean().nullable(),
    /** `default`: OmniBridge's own suggestion. `admin`: somebody of this workspace decided. */
    decided_by: z.enum(['default', 'admin']).nullable(),
    decided_at: At.nullable(),
    /** The fees of this type in the user's companies, whole history. */
    fee_count: z.number().int().min(0),
    gross_pence: SignedPence,
    last_charged_on: Day.nullable(),
  })
  .meta({ id: 'FeeType' });

/** The types that need a decision come first. `undecided` counts them, whatever the filter. */
export const listFeeTypes = defineRoute({
  id: 'listFeeTypes',
  method: 'GET',
  path: '/finance/fee-types',
  summary: 'Fee types and how their VAT is treated',
  query: z.object({ provider: Provider.optional(), undecided: Bool.optional() }),
  responses: {
    200: z.object({ items: z.array(FeeTypeSchema), undecided: z.number().int().min(0) }),
  },
  ...financeTab,
});

/**
 * FEE-2: decides a fee type. The derived VAT of its fees in open periods is worked out again; a
 * filed period, and VAT the channel gave itself, never change. Audited.
 */
export const setFeeType = defineRoute({
  id: 'setFeeType',
  method: 'PUT',
  path: '/finance/fee-types/:feeTypeId',
  summary: 'Decide how a fee type’s VAT is treated',
  params: z.object({ feeTypeId: z.uuid() }),
  body: z
    .union([
      z.object({ treatment: z.literal('uk_vat'), amount_includes_vat: z.boolean() }).strict(),
      z.object({ treatment: z.enum(['reverse_charge', 'no_vat']) }).strict(),
    ])
    .meta({ id: 'FeeTypeDecision' }),
  responses: { 200: FeeTypeSchema },
  ...financeAdmin,
});

/**
 * ADR-112 (5): the VAT total on the channel's own invoice, per account and month, beside the VAT
 * OmniBridge counted on that month's fees.
 */
export const ChannelInvoiceVatSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    month: Month,
    counted_vat_pence: SignedPence,
    /** Null: nobody entered it, so there is no line in the settlement. */
    invoice_vat_pence: SignedPence.nullable(),
    /** Invoice less counted: the one labelled line in the settlement. Null without an invoice. */
    difference_pence: SignedPence.nullable(),
    /** The month is in a filed period, so it cannot change. */
    filed: z.boolean(),
  })
  .meta({ id: 'ChannelInvoiceVat' });

/** One row per account and month that has fees or an entered total, newest month first. */
export const listChannelInvoiceVat = defineRoute({
  id: 'listChannelInvoiceVat',
  method: 'GET',
  path: '/finance/channel-invoices',
  summary: 'VAT on the channels’ own invoices, per account and month',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    channel_account_id: z.uuid().optional(),
    from_month: Month.optional(),
    to_month: Month.optional(),
  }),
  responses: { 200: pagedOf(ChannelInvoiceVatSchema) },
  ...financeTab,
});

/** Negative when the channel gave back more than it charged. Null takes the total away again. 409 `period_filed`. Audited. */
export const setChannelInvoiceVat = defineRoute({
  id: 'setChannelInvoiceVat',
  method: 'PUT',
  path: '/finance/channel-invoices/:accountId/:month',
  summary: 'Enter the VAT total of a channel’s invoice',
  params: z.object({ accountId: z.uuid(), month: Month }),
  body: z.object({ invoice_vat_pence: AnyPence.nullable() }).strict(),
  responses: { 200: ChannelInvoiceVatSchema },
  ...financeAdmin,
});

// ---- Payouts (FEE-4) ---------------------------------------------------------------------------

/**
 * FEE-4. Every figure has the sign it has in the payout (refunds and fees are negative), so:
 * net_paid = gross_sales + refunds + fees + reserves + other + unexplained.
 */
const payoutFigures = {
  gross_sales_pence: SignedPence,
  refunds_pence: SignedPence,
  /** With their VAT. */
  fees_pence: SignedPence,
  /** The VAT inside `fees_pence`. Never added again. */
  fee_vat_pence: SignedPence,
  /** Held back by the channel (negative) or released (positive). */
  reserves_pence: SignedPence,
  other_pence: SignedPence,
  /** What the channel paid beyond the rows it gave. 0 when everything adds up; else show it. */
  unexplained_pence: SignedPence,
  net_paid_pence: SignedPence,
};

export const PayoutSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    channel_account_id: z.uuid(),
    /** The channel's payout ID. */
    payout_ref: z.string(),
    /** `open`: the channel is still adding to it, so its figures change. */
    state: z.enum(['open', 'on_its_way', 'paid', 'failed']),
    period_from: Day.nullable(),
    period_to: Day.nullable(),
    paid_on: Day.nullable(),
    ...payoutFigures,
  })
  .meta({ id: 'Payout' });

/** `from` and `to` are on `paid_on`; without them, payouts not paid yet are here too, first. */
export const listPayouts = defineRoute({
  id: 'listPayouts',
  method: 'GET',
  path: '/finance/payouts',
  summary: 'Payouts per channel account',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    channel_account_id: z.uuid().optional(),
    from: Day.optional(),
    to: Day.optional(),
  }),
  responses: {
    200: pagedOf(PayoutSchema).extend({
      totals: z.object(payoutFigures).meta({ id: 'PayoutTotals' }),
    }),
  },
  ...financeTab,
});

export const PayoutRowSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['sale', 'refund', 'fee', 'reserve', 'other']),
    /** What it is, in words: a fee's label, "Sale", "Reserve released". Never a memo. */
    label: z.string(),
    order: FinanceOrderRefSchema.nullable(),
    posted_on: Day,
    /** With the sign it has in the payout. */
    amount_pence: SignedPence,
  })
  .meta({ id: 'PayoutRow' });

/** FIN-2: one payout and, page by page, the rows it is made of. */
export const getPayout = defineRoute({
  id: 'getPayout',
  method: 'GET',
  path: '/finance/payouts/:payoutId',
  summary: 'One payout with its rows',
  params: z.object({ payoutId: z.uuid() }),
  query: pageQuery.extend({ kind: PayoutRowSchema.shape.kind.optional() }),
  responses: { 200: z.object({ payout: PayoutSchema, rows: pagedOf(PayoutRowSchema) }) },
  ...financeTab,
});

// ---- Transfers between companies (ICT-1 to ICT-4) ----------------------------------------------

export const TransferTypeSchema = z
  .enum(['fulfilment_service', 'overhead_recharge', 'stock_recharge', 'other'])
  .meta({ id: 'TransferType' });

/** ICT-1, chosen per line. `internal` has no VAT effect at all. */
export const TransferVatSchema = z
  .enum(['standard', 'zero', 'internal'])
  .meta({ id: 'TransferVat' });

/**
 * `draft`: a stock recharge OmniBridge suggests (ICT-5); it counts nowhere until an admin confirms
 * it. `dismissed` and `deleted` ones are kept with their history and count nowhere.
 */
export const TransferStateSchema = z
  .enum(['draft', 'posted', 'dismissed', 'deleted'])
  .meta({ id: 'TransferState' });

export const TransferLineSchema = z
  .object({ description: z.string(), net_pence: Pence, vat_treatment: TransferVatSchema })
  .meta({ id: 'TransferLine' });

export const TransferSchema = z
  .object({
    id: z.uuid(),
    /** The number on the PDF. Null while it is a draft. */
    reference: z.string().nullable(),
    state: TransferStateSchema,
    from_company_id: z.uuid(),
    to_company_id: z.uuid(),
    type: TransferTypeSchema,
    transfer_date: Day,
    description: z.string(),
    net_pence: PenceTotal,
    /** Rounded once per rate, not per line (ADR-112 6). */
    vat_pence: PenceTotal,
    gross_pence: PenceTotal,
    /** Goes up with every edit. Send it back as `expected_version`. */
    version: z.number().int().min(1),
    created_at: At,
    updated_at: At,
  })
  .meta({ id: 'Transfer' });

/** ICT-4: kept for good, with the reason of every edit and deletion. */
export const TransferHistoryEntrySchema = FinanceHistoryEntrySchema.extend({
  action: z.enum(['suggested', 'created', 'edited', 'confirmed', 'dismissed', 'deleted']),
  version: z.number().int().min(1),
}).meta({ id: 'TransferHistoryEntry' });

export const TransferDetailSchema = TransferSchema.extend({
  lines: z.array(TransferLineSchema),
  /** VAT per rate, as on the PDF. */
  vat_groups: z.array(
    z.object({ vat_treatment: TransferVatSchema, net_pence: PenceTotal, vat_pence: PenceTotal }),
  ),
  /** The versions that have a PDF, newest first. Empty for a draft. */
  pdf_versions: z.array(z.object({ version: z.number().int().min(1), created_at: At })),
  history: z.array(TransferHistoryEntrySchema),
}).meta({ id: 'TransferDetail' });

const TransferParams = z.object({ transferId: z.uuid() });

/** `company_id` matches either side. Drafts and posted ones, unless `state` says otherwise. */
export const listTransfers = defineRoute({
  id: 'listTransfers',
  method: 'GET',
  path: '/finance/transfers',
  summary: 'Transfers between companies',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    state: TransferStateSchema.optional(),
    type: TransferTypeSchema.optional(),
    from: Day.optional(),
    to: Day.optional(),
  }),
  responses: {
    200: pagedOf(TransferSchema).extend({
      /** Drafts waiting for an admin, whatever the filter. */
      drafts: z.number().int().min(0),
    }),
  },
  ...financeTab,
});

export const getTransfer = defineRoute({
  id: 'getTransfer',
  method: 'GET',
  path: '/finance/transfers/:transferId',
  summary: 'One transfer with its lines, history and PDF versions',
  params: TransferParams,
  responses: { 200: TransferDetailSchema },
  ...financeTab,
});

/** Lines on one transfer. */
export const TRANSFER_LINES_MAX = 50;

const transferFields = {
  type: TransferTypeSchema,
  transfer_date: Day,
  description: z.string().trim().min(1).max(500),
  lines: z
    .array(
      z
        .object({
          description: z.string().trim().min(1).max(200),
          net_pence: Pence.min(1),
          vat_treatment: TransferVatSchema,
        })
        .strict(),
    )
    .min(1)
    .max(TRANSFER_LINES_MAX)
    .refine((lines) => lines.reduce((sum, l) => sum + l.net_pence, 0) <= 1_000_000_000, {
      message: 'must be at most £10,000,000 together',
    }),
};

/**
 * ICT-2, ICT-3: posts it at once and makes its PDF. 409 `period_filed` on either side.
 * `client_ref` makes a repeat harmless: the transfer of the first request comes back.
 */
export const createTransfer = defineRoute({
  id: 'createTransfer',
  method: 'POST',
  path: '/finance/transfers',
  summary: 'Record a transfer between two companies',
  body: z
    .object({
      /** A new UUID for each transfer the user writes. */
      client_ref: z.uuid(),
      from_company_id: z.uuid(),
      to_company_id: z.uuid(),
      ...transferFields,
    })
    .strict()
    .refine((t) => t.from_company_id !== t.to_company_id, {
      message: 'must be another company',
      path: ['to_company_id'],
    })
    .meta({ id: 'TransferCreate' }),
  responses: { 201: TransferDetailSchema },
  ...financeTab,
});

const ExpectedVersion = z.number().int().min(1);

/**
 * ICT-4: a draft or a posted one. The companies never change: delete it and record another. A
 * posted one gets a new PDF version. 409 `version_conflict` when somebody else changed it first,
 * `period_filed` for the old or the new date.
 */
export const updateTransfer = defineRoute({
  id: 'updateTransfer',
  method: 'PATCH',
  path: '/finance/transfers/:transferId',
  summary: 'Edit a transfer, with a reason',
  params: TransferParams,
  body: z
    .object({
      expected_version: ExpectedVersion,
      reason: Reason,
      type: transferFields.type.optional(),
      transfer_date: transferFields.transfer_date.optional(),
      description: transferFields.description.optional(),
      /** All lines of the transfer, not only the changed ones. */
      lines: transferFields.lines.optional(),
    })
    .strict()
    .meta({ id: 'TransferUpdate' }),
  responses: { 200: TransferDetailSchema },
  ...financeAdmin,
});

/** ICT-4: a POST, because the reason is kept in the history, which stays readable. */
export const deleteTransfer = defineRoute({
  id: 'deleteTransfer',
  method: 'POST',
  path: '/finance/transfers/:transferId/delete',
  summary: 'Delete a posted transfer, with a reason',
  params: TransferParams,
  body: z.object({ expected_version: ExpectedVersion, reason: Reason }).strict(),
  responses: { 200: TransferDetailSchema },
  ...financeAdmin,
});

/** ICT-5: posts a draft. `dismiss` says no to it: the same month is not suggested again. */
export const decideTransferDraft = defineRoute({
  id: 'decideTransferDraft',
  method: 'POST',
  path: '/finance/transfers/:transferId/decision',
  summary: 'Confirm or dismiss a suggested transfer',
  params: TransferParams,
  body: z
    .object({ expected_version: ExpectedVersion, decision: z.enum(['confirm', 'dismiss']) })
    .strict(),
  responses: { 200: TransferDetailSchema },
  ...financeAdmin,
});

/** ICT-3: the "Intercompany transfer record" of one version. */
export const downloadTransferPdf = defineRoute({
  id: 'downloadTransferPdf',
  method: 'GET',
  path: '/finance/transfers/:transferId/pdf/:version',
  summary: 'A transfer’s PDF',
  params: TransferParams.extend({ version: z.coerce.number().int().min(1).max(100_000) }),
  responses: { 200: FileDownloadSchema },
  ...financeTab,
});

export const financeSourceRoutes = [
  listFinanceSources,
  listChannelFees,
  listFeeTypes,
  setFeeType,
  listChannelInvoiceVat,
  setChannelInvoiceVat,
  listPayouts,
  getPayout,
  listTransfers,
  getTransfer,
  createTransfer,
  updateTransfer,
  deleteTransfer,
  decideTransferDraft,
  downloadTransferPdf,
] as const;
