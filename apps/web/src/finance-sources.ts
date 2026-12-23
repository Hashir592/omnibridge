import { Readable } from 'node:stream';
import type { financeSourceRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult } from '@omnibridge/contract';
import { ApiError, pence } from '@omnibridge/core';
import type {
  ChannelFinanceRepository,
  FeeRow,
  FeeTotals,
  FeeTypeRow,
  FinanceActor,
  FinanceSourceRow,
  InvoiceVatRow,
  OrderRef,
  PayoutFigures,
  PayoutRow,
  TransferDetail,
  TransferLine,
  TransferRepository,
  TransferRow,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';
import { given, refused } from './finance.ts';

/*
 * M17 Finance II, the sources (T-1701, ADR-112): channel fees, payouts and transfers between
 * companies. Each request is one transaction, and company scope is row-level security, as in M16.
 * The worker reads the channels; nothing here calls one.
 */

export interface FinanceSourceOptions {
  channels: ChannelFinanceRepository;
  transfers: TransferRepository;
  /** False until OmniBridge has eBay's signing key, without which eBay gives no figures. */
  ebayReady: () => Promise<boolean>;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

function source(s: FinanceSourceRow, ebayReady: boolean) {
  const state = s.reconnect
    ? ('reconnect' as const)
    : s.provider === 'ebay' && !ebayReady
      ? ('not_ready' as const)
      : s.failing
        ? ('failing' as const)
        : s.lastReadAt === null
          ? ('reading_history' as const)
          : ('working' as const);
  return {
    channel_account_id: s.channelAccountId,
    company_id: s.companyId,
    provider: s.provider,
    state,
    history_from: s.historyFrom,
    last_read_at: s.lastReadAt?.toISOString() ?? null,
  };
}

const order = (o: OrderRef | null) => (o === null ? null : { id: o.id, order_ref: o.orderRef });

const feeTotals = (t: FeeTotals) => ({
  net_pence: Number(t.net),
  vat_pence: Number(t.vat),
  gross_pence: Number(t.gross),
  reverse_charge_vat_pence: Number(t.reverseChargeVat),
});

const fee = (f: FeeRow) => ({
  id: f.id,
  company_id: f.companyId,
  channel_account_id: f.channelAccountId,
  fee_type: f.feeType,
  transaction_ref: f.transactionRef,
  order: order(f.order),
  charged_on: f.chargedOn,
  counted_on: f.countedOn,
  treatment: f.treatment,
  vat_source: f.vatSource,
  ...feeTotals(f),
});

const feeTypeBody = (t: FeeTypeRow) => ({
  id: t.id,
  provider: t.provider,
  code: t.code,
  label: t.label,
  treatment: t.treatment,
  amount_includes_vat: t.includesVat,
  decided_by: t.decidedBy,
  decided_at: t.decidedAt?.toISOString() ?? null,
  fee_count: t.feeCount,
  gross_pence: Number(t.gross),
  last_charged_on: t.lastChargedOn,
});

const invoiceVat = (r: InvoiceVatRow) => ({
  channel_account_id: r.channelAccountId,
  company_id: r.companyId,
  month: r.month,
  counted_vat_pence: Number(r.counted),
  invoice_vat_pence: r.invoice === null ? null : Number(r.invoice),
  difference_pence: r.invoice === null ? null : Number(r.invoice - r.counted),
  filed: r.filed,
});

const payoutFigures = (p: PayoutFigures) => ({
  gross_sales_pence: Number(p.grossSales),
  refunds_pence: Number(p.refunds),
  fees_pence: Number(p.fees),
  fee_vat_pence: Number(p.feeVat),
  reserves_pence: Number(p.reserves),
  other_pence: Number(p.other),
  unexplained_pence: Number(p.unexplained),
  net_paid_pence: Number(p.net),
});

const payout = (p: PayoutRow) => ({
  id: p.id,
  company_id: p.companyId,
  channel_account_id: p.channelAccountId,
  payout_ref: p.payoutRef,
  state: p.state,
  period_from: p.periodFrom,
  period_to: p.periodTo,
  paid_on: p.paidOn,
  ...payoutFigures(p),
});

const transfer = (t: TransferRow) => ({
  id: t.id,
  reference: t.reference,
  state: t.state,
  from_company_id: t.fromCompanyId,
  to_company_id: t.toCompanyId,
  type: t.type,
  transfer_date: t.date,
  description: t.description,
  net_pence: Number(t.net),
  vat_pence: Number(t.vat),
  gross_pence: Number(t.gross),
  version: t.version,
  created_at: t.createdAt.toISOString(),
  updated_at: t.updatedAt.toISOString(),
});

const transferDetail = (t: TransferDetail) => ({
  ...transfer(t),
  lines: t.lines.map((l) => ({
    description: l.description,
    net_pence: Number(l.net),
    vat_treatment: l.vat,
  })),
  vat_groups: t.groups.map((g) => ({
    vat_treatment: g.treatment,
    net_pence: Number(g.net),
    vat_pence: Number(g.vat),
  })),
  pdf_versions: t.pdfVersions.map((v) => ({
    version: v.version,
    created_at: v.createdAt.toISOString(),
  })),
  history: t.history.map((h) => ({
    at: h.at.toISOString(),
    action: h.action,
    version: h.version,
    user_name: h.userName,
    reason: h.reason,
    changes: h.changes,
  })),
});

const transferLines = (
  lines: readonly { description: string; net_pence: number; vat_treatment: TransferLine['vat'] }[],
): TransferLine[] =>
  lines.map((l) => ({
    description: l.description,
    net: pence(BigInt(l.net_pence)),
    vat: l.vat_treatment,
  }));

export function financeSourceHandlers(
  options?: FinanceSourceOptions,
): Handlers<typeof financeSourceRoutes> {
  /** Without its options every route answers 404. */
  if (options === undefined) {
    return {
      listFinanceSources: notFound,
      listChannelFees: notFound,
      listFeeTypes: notFound,
      setFeeType: notFound,
      listChannelInvoiceVat: notFound,
      setChannelInvoiceVat: notFound,
      listPayouts: notFound,
      getPayout: notFound,
      listTransfers: notFound,
      getTransfer: notFound,
      createTransfer: notFound,
      updateTransfer: notFound,
      deleteTransfer: notFound,
      decideTransferDraft: notFound,
      downloadTransferPdf: notFound,
    };
  }
  const { channels, transfers, ebayReady } = options;

  const by = (session: { userId: string }, request: { ip: string }): FinanceActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });
  const slice = (query: { page: number; limit: number }) => ({
    offset: pageOffset(query),
    limit: query.limit,
  });
  const paged = <T>(query: { page: number; limit: number }, items: T[], total: number) =>
    pageResult({
      items,
      page: query.page,
      limit: query.limit,
      countUpTo: () => Promise.resolve(total),
    });

  return {
    listFinanceSources: async ({ tenant, query }) => {
      const rows = await channels.sources(tenant, query.company_id).catch(refused);
      const ready = rows.some((r) => r.provider === 'ebay') ? await ebayReady() : true;
      return { status: 200, body: { items: rows.map((r) => source(r, ready)) } };
    },

    listChannelFees: async ({ tenant, query }) => {
      const found = await channels
        .listFees(
          tenant,
          given({
            companyId: query.company_id,
            channelAccountId: query.channel_account_id,
            feeTypeId: query.fee_type_id,
            orderId: query.order_id,
            vatSource: query.vat_source,
            from: query.from,
            to: query.to,
          }),
          slice(query),
        )
        .catch(refused);
      const page = await paged(query, found.items.map(fee), found.total);
      return { status: 200, body: { ...page, totals: feeTotals(found.totals) } };
    },

    listFeeTypes: async ({ tenant, query }) => {
      const found = await channels.listFeeTypes(
        tenant,
        given({
          provider: query.provider,
          undecided: query.undecided === undefined ? undefined : query.undecided === 'true',
        }),
      );
      return {
        status: 200,
        body: { items: found.items.map(feeTypeBody), undecided: found.undecided },
      };
    },

    setFeeType: async ({ tenant, session, request, params, body }) => {
      const saved = await channels
        .setFeeType(tenant, by(session, request), params.feeTypeId, {
          treatment: body.treatment,
          includesVat: body.treatment === 'uk_vat' ? body.amount_includes_vat : null,
        })
        .catch(refused);
      return { status: 200, body: feeTypeBody(saved) };
    },

    listChannelInvoiceVat: async ({ tenant, query }) => {
      const found = await channels
        .listInvoiceVat(
          tenant,
          given({
            companyId: query.company_id,
            channelAccountId: query.channel_account_id,
            fromMonth: query.from_month,
            toMonth: query.to_month,
          }),
          slice(query),
        )
        .catch(refused);
      return { status: 200, body: await paged(query, found.items.map(invoiceVat), found.total) };
    },

    setChannelInvoiceVat: async ({ tenant, session, request, params, body }) => {
      const vat = body.invoice_vat_pence;
      const saved = await channels
        .setInvoiceVat(tenant, by(session, request), {
          channelAccountId: params.accountId,
          month: params.month,
          vat: vat === null ? null : BigInt(vat),
        })
        .catch(refused);
      return { status: 200, body: invoiceVat(saved) };
    },

    listPayouts: async ({ tenant, query }) => {
      const found = await channels
        .listPayouts(
          tenant,
          given({
            companyId: query.company_id,
            channelAccountId: query.channel_account_id,
            from: query.from,
            to: query.to,
          }),
          slice(query),
        )
        .catch(refused);
      const page = await paged(query, found.items.map(payout), found.total);
      return { status: 200, body: { ...page, totals: payoutFigures(found.totals) } };
    },

    getPayout: async ({ tenant, params, query }) => {
      const found = await channels
        .getPayout(tenant, params.payoutId, query.kind, slice(query))
        .catch(refused);
      const rows = found.rows.items.map((r) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        order: order(r.order),
        posted_on: r.postedOn,
        amount_pence: Number(r.amount),
      }));
      return {
        status: 200,
        body: { payout: payout(found.payout), rows: await paged(query, rows, found.rows.total) },
      };
    },

    listTransfers: async ({ tenant, query }) => {
      const found = await transfers
        .list(
          tenant,
          given({
            companyId: query.company_id,
            state: query.state,
            type: query.type,
            from: query.from,
            to: query.to,
          }),
          slice(query),
        )
        .catch(refused);
      const page = await paged(query, found.items.map(transfer), found.total);
      return { status: 200, body: { ...page, drafts: found.drafts } };
    },

    getTransfer: async ({ tenant, params }) => ({
      status: 200,
      body: transferDetail(await transfers.get(tenant, params.transferId).catch(refused)),
    }),

    createTransfer: async ({ tenant, session, request, body }) => {
      const made = await transfers
        .create(tenant, by(session, request), {
          clientRef: body.client_ref,
          fromCompanyId: body.from_company_id,
          toCompanyId: body.to_company_id,
          type: body.type,
          date: body.transfer_date,
          description: body.description,
          lines: transferLines(body.lines),
        })
        .catch(refused);
      return { status: 201, body: transferDetail(made) };
    },

    updateTransfer: async ({ tenant, session, request, params, body }) => {
      const saved = await transfers
        .update(
          tenant,
          by(session, request),
          params.transferId,
          body.expected_version,
          body.reason,
          given({
            type: body.type,
            date: body.transfer_date,
            description: body.description,
            lines: body.lines === undefined ? undefined : transferLines(body.lines),
          }),
        )
        .catch(refused);
      return { status: 200, body: transferDetail(saved) };
    },

    deleteTransfer: async ({ tenant, session, request, params, body }) => {
      const gone = await transfers
        .delete(tenant, by(session, request), params.transferId, body.expected_version, body.reason)
        .catch(refused);
      return { status: 200, body: transferDetail(gone) };
    },

    decideTransferDraft: async ({ tenant, session, request, params, body }) => {
      const decided = await transfers
        .decide(
          tenant,
          by(session, request),
          params.transferId,
          body.expected_version,
          body.decision,
        )
        .catch(refused);
      return { status: 200, body: transferDetail(decided) };
    },

    downloadTransferPdf: async ({ tenant, params }) => {
      const { pdf } = await transfers.pdf(tenant, params.transferId, params.version).catch(refused);
      return {
        status: 200,
        body: {
          stream: Readable.from([pdf]),
          contentType: 'application/pdf',
          sizeBytes: pdf.length,
        },
      };
    },
  };
}
