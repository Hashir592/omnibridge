/**
 * The Finance II routes (T-1701, T-1702) through the typed client: fees, payouts, transfers, the
 * VAT settlement, the P&L, the accountant's files and the finance settings. The shapes and what
 * each field means are in packages/contract/src/routes/finance-sources.ts and finance-figures.ts.
 */
import type { components } from '@omnibridge/contract/client';
import { api, csrfHeaders, defined, read, reply, type Paged } from '../../auth/api.ts';

type Schemas = components['schemas'];
export type FinanceSource = Schemas['FinanceSource'];
export type ChannelFee = Schemas['ChannelFee'];
export type FeeTotals = Schemas['ChannelFeeTotals'];
export type FeeType = Schemas['FeeType'];
export type FeeTreatment = Schemas['FeeTreatment'];
export type FeeVatSource = Schemas['FeeVatSource'];
export type FeeTypeDecision = Schemas['FeeTypeDecisionInput'];
export type ChannelInvoiceVat = Schemas['ChannelInvoiceVat'];
export type Payout = Schemas['Payout'];
export type PayoutTotals = Schemas['PayoutTotals'];
export type PayoutRow = Schemas['PayoutRow'];
export type OrderRef = Schemas['FinanceOrderRef'];
export type Transfer = Schemas['Transfer'];
export type TransferDetail = Schemas['TransferDetail'];
export type TransferLine = Schemas['TransferLine'];
export type TransferType = Schemas['TransferType'];
export type TransferVat = Schemas['TransferVat'];
export type TransferState = Schemas['TransferState'];
export type TransferHistoryEntry = Schemas['TransferHistoryEntry'];
export type TransferCreate = Schemas['TransferCreateInput'];
export type TransferUpdate = Schemas['TransferUpdateInput'];
export type FigureRow = Schemas['FigureRow'];
export type VatPeriod = Schemas['VatPeriod'];
export type VatPeriods = Schemas['VatPeriods'];
export type VatCycle = VatPeriods['cycle'];
export type VatFigure = Schemas['VatFigure'];
export type VatLine = Schemas['VatLine'];
export type VatSettlement = Schemas['VatSettlement'];
export type ProfitAndLoss = Schemas['ProfitAndLoss'];
export type PnlFigure = Schemas['PnlFigure'];
export type PnlRowsLine = Schemas['PnlRowsLine'];
export type PnlTotals = Schemas['PnlTotals'];
export type CostBasis = Schemas['CostBasis'];
export type FinanceReport = Schemas['FinanceReport'];
export type XeroAccounts = Schemas['XeroAccounts'];
export type XeroLine = Schemas['XeroLine'];
export type XeroAccountsUpdate = Schemas['XeroAccountsUpdateInput'];
export type FinanceSettings = Schemas['FinanceSettings'];
export type FinanceSettingsUpdate = Schemas['FinanceSettingsUpdateInput'];
export type ChannelVat = Schemas['ChannelVat'];
export type VatAccounting = Schemas['VatAccounting'];

export interface DayRange {
  from: string;
  to: string;
}
type Opt<T> = { [K in keyof T]?: T[K] | undefined };
type PageAsk = Opt<{ page: number; limit: number }>;

export type FeeQuery = PageAsk &
  Opt<{
    company_id: string;
    channel_account_id: string;
    fee_type_id: string;
    order_id: string;
    vat_source: FeeVatSource;
    from: string;
    to: string;
  }>;
export type PayoutQuery = PageAsk &
  Opt<{ company_id: string; channel_account_id: string; from: string; to: string }>;
export type TransferQuery = PageAsk &
  Opt<{
    company_id: string;
    state: TransferState;
    type: TransferType;
    from: string;
    to: string;
  }>;
export type InvoiceQuery = PageAsk &
  Opt<{ company_id: string; channel_account_id: string; from_month: string; to_month: string }>;
export type VatRowsQuery = PageAsk &
  DayRange & { line: VatLine } & Opt<{ rate_bp: number; channel_account_id: string }>;
export type PnlRowsQuery = PageAsk &
  DayRange & { line: PnlRowsLine } & Opt<{
    company_id: string;
    channel_account_id: string;
    category_id: string;
  }>;
export type FigureRows = Paged<FigureRow> & { total_pence: number };

const company = (companyId: string) => ({ companyId });
const transfer = (transferId: string) => ({ params: { path: { transferId } } });

export const figuresApi = {
  sources: async (companyId?: string) =>
    (
      await read<{ items: FinanceSource[] }>(
        api.GET('/finance/sources', { params: { query: defined({ company_id: companyId }) } }),
      )
    ).items,

  fees: (q: FeeQuery) =>
    read<Paged<ChannelFee> & { totals: FeeTotals }>(
      api.GET('/finance/fees', { params: { query: defined(q) } }),
    ),
  feeTypes: () => read<{ items: FeeType[]; undecided: number }>(api.GET('/finance/fee-types', {})),
  setFeeType: async (feeTypeId: string, body: FeeTypeDecision) =>
    reply<FeeType>(
      api.PUT('/finance/fee-types/{feeTypeId}', {
        params: { path: { feeTypeId } },
        body,
        headers: await csrfHeaders(),
      }),
    ),
  invoices: (q: InvoiceQuery) =>
    read<Paged<ChannelInvoiceVat>>(
      api.GET('/finance/channel-invoices', { params: { query: defined(q) } }),
    ),
  setInvoice: async (accountId: string, month: string, pence: number | null) =>
    reply<ChannelInvoiceVat>(
      api.PUT('/finance/channel-invoices/{accountId}/{month}', {
        params: { path: { accountId, month } },
        body: { invoice_vat_pence: pence },
        headers: await csrfHeaders(),
      }),
    ),

  payouts: (q: PayoutQuery) =>
    read<Paged<Payout> & { totals: PayoutTotals }>(
      api.GET('/finance/payouts', { params: { query: defined(q) } }),
    ),
  payout: (payoutId: string, q: PageAsk & Opt<{ kind: PayoutRow['kind'] }>) =>
    read<{ payout: Payout; rows: Paged<PayoutRow> }>(
      api.GET('/finance/payouts/{payoutId}', {
        params: { path: { payoutId }, query: defined(q) },
      }),
    ),

  transfers: (q: TransferQuery) =>
    read<Paged<Transfer> & { drafts: number }>(
      api.GET('/finance/transfers', { params: { query: defined(q) } }),
    ),
  transfer: (id: string) =>
    read<TransferDetail>(api.GET('/finance/transfers/{transferId}', transfer(id))),
  createTransfer: async (body: TransferCreate) =>
    reply<TransferDetail>(api.POST('/finance/transfers', { body, headers: await csrfHeaders() })),
  updateTransfer: async (id: string, body: TransferUpdate) =>
    reply<TransferDetail>(
      api.PATCH('/finance/transfers/{transferId}', {
        ...transfer(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  deleteTransfer: async (id: string, version: number, reason: string) =>
    reply<TransferDetail>(
      api.POST('/finance/transfers/{transferId}/delete', {
        ...transfer(id),
        body: { expected_version: version, reason },
        headers: await csrfHeaders(),
      }),
    ),
  decideDraft: async (id: string, version: number, decision: 'confirm' | 'dismiss') =>
    reply<TransferDetail>(
      api.POST('/finance/transfers/{transferId}/decision', {
        ...transfer(id),
        body: { expected_version: version, decision },
        headers: await csrfHeaders(),
      }),
    ),
  transferPdf: (transferId: string, version: number) =>
    reply<Blob>(
      api.GET('/finance/transfers/{transferId}/pdf/{version}', {
        params: { path: { transferId, version } },
        parseAs: 'blob',
      }),
    ),

  vatPeriods: (companyId: string) =>
    read<VatPeriods>(
      api.GET('/finance/vat/companies/{companyId}/periods', {
        params: { path: company(companyId) },
      }),
    ),
  confirmCycle: async (companyId: string, cycle: VatCycle) =>
    reply<{ cycle: VatCycle; cycle_confirmed: true; applies_from: string }>(
      api.PUT('/finance/vat/companies/{companyId}/cycle', {
        params: { path: company(companyId) },
        body: { cycle },
        headers: await csrfHeaders(),
      }),
    ),
  settlement: (companyId: string, range: DayRange) =>
    read<VatSettlement>(
      api.GET('/finance/vat/companies/{companyId}/settlement', {
        params: { path: company(companyId), query: range },
      }),
    ),
  vatRows: (companyId: string, q: VatRowsQuery) =>
    read<FigureRows>(
      api.GET('/finance/vat/companies/{companyId}/rows', {
        params: { path: company(companyId), query: { ...defined(q), ...rowsKey(q) } },
      }),
    ),
  /** 409 `figures_changed` when the figures are not the ones of `key` any more. */
  file: async (companyId: string, range: DayRange, key: string) =>
    reply<VatSettlement>(
      api.POST('/finance/vat/companies/{companyId}/file', {
        params: { path: company(companyId) },
        body: { from: range.from, to: range.to, figures_key: key },
        headers: await csrfHeaders(),
      }),
    ),
  unlock: async (companyId: string, range: DayRange, reason: string) =>
    reply<VatSettlement>(
      api.POST('/finance/vat/companies/{companyId}/unlock', {
        params: { path: company(companyId) },
        body: { from: range.from, to: range.to, reason },
        headers: await csrfHeaders(),
      }),
    ),

  profitAndLoss: (q: DayRange & Opt<{ company_id: string }> & { compare: boolean }) =>
    read<ProfitAndLoss>(
      api.GET('/finance/profit-and-loss', {
        params: {
          query: {
            ...defined({ company_id: q.company_id }),
            from: q.from,
            to: q.to,
            compare: q.compare ? 'true' : 'false',
          },
        },
      }),
    ),
  pnlRows: (q: PnlRowsQuery) =>
    read<FigureRows>(
      api.GET('/finance/profit-and-loss/rows', {
        params: { query: { ...defined(q), ...rowsKey(q) } },
      }),
    ),

  report: (report: FinanceReport, q: DayRange & Opt<{ company_id: string }>) =>
    reply<Blob>(
      api.GET('/finance/reports/{report}', {
        params: { path: { report }, query: { ...defined(q), from: q.from, to: q.to } },
        parseAs: 'blob',
      }),
    ),
  attachments: (q: DayRange & Opt<{ company_id: string }>) =>
    reply<Blob>(
      api.GET('/finance/expense-attachments', {
        params: { query: { ...defined(q), from: q.from, to: q.to } },
        parseAs: 'blob',
      }),
    ),
  xeroJournals: (companyId: string, range: DayRange) =>
    reply<Blob>(
      api.GET('/finance/xero/companies/{companyId}/journals', {
        params: { path: company(companyId), query: range },
        parseAs: 'blob',
      }),
    ),
  xeroAccounts: (companyId: string) =>
    read<XeroAccounts>(
      api.GET('/finance/xero/companies/{companyId}/accounts', {
        params: { path: company(companyId) },
      }),
    ),
  setXeroAccounts: async (companyId: string, body: XeroAccountsUpdate) =>
    reply<XeroAccounts>(
      api.PATCH('/finance/xero/companies/{companyId}/accounts', {
        params: { path: company(companyId) },
        body,
        headers: await csrfHeaders(),
      }),
    ),

  settings: () => read<FinanceSettings>(api.GET('/finance/settings')),
  updateSettings: async (body: FinanceSettingsUpdate) =>
    reply<FinanceSettings>(api.PATCH('/finance/settings', { body, headers: await csrfHeaders() })),
  setChannelVat: async (accountId: string, accounting: VatAccounting, from: string) =>
    reply<ChannelVat>(
      api.PUT('/finance/settings/channel-vat/{accountId}', {
        params: { path: { accountId } },
        body: { accounting, from },
        headers: await csrfHeaders(),
      }),
    ),
};

/** The fields a rows request always has, which `defined` can only call optional. */
function rowsKey<L>(q: DayRange & { line: L }) {
  return { line: q.line, from: q.from, to: q.to };
}
