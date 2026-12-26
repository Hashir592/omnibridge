/**
 * The synthetic books behind the Finance II mock (T-0330): fees, payouts, transfers and every row a
 * VAT or P&L figure is made of. A figure is always the sum of rows here, as on the server (FIN-2),
 * so each drill-down adds up. The routes are in financeFiguresApi.ts.
 */
import type {
  ChannelFee,
  FeeType,
  FigureRow,
  Payout,
  PayoutRow,
  PnlRowsLine,
  TransferDetail,
  TransferLine,
  VatCycle,
  VatLine,
} from '../routes/finance/figures-api.ts';
import { addDays, addMonths, todayLondon } from '../lib/dates.ts';
import { channelAccounts, newAccounts } from './data.ts';
import { mockCosts } from './financeApi.ts';
import { uid } from './ids.ts';
import { ago, DAY, rng } from './random.ts';

/** One row behind a figure, with the line it counts on and what it adds to it. */
export interface BookRow extends FigureRow {
  vat_line: VatLine | null;
  rate_bp: number | null;
  pnl_line: PnlRowsLine | null;
  pnl_pence: number;
  category_id: string | null;
}

export interface Filing {
  at: string;
  action: 'filed' | 'unlocked';
  user_name: string | null;
  reason: string | null;
  settlement_pence: number;
}

export const accounts = [...channelAccounts, ...newAccounts];
export const accountOf = (id: string | null) => accounts.find((a) => a.id === id);
/** The accounts that have fees; ca_6 is still reading its history and ca_5 is not set up. */
const FEE_ACCOUNTS = ['ca_1', 'ca_2', 'ca_3'];

const MONTHS_BACK = 15;
const third = (net: number) => Math.round(net / 5);

type StoredFee = Omit<ChannelFee, 'fee_type' | 'treatment' | 'vat_source'> & {
  type_id: string;
  given: boolean;
  /** What the channel took, before anybody decided what is in it. */
  charged_pence: number;
};

export let feeTypes: FeeType[] = [];
let storedFees: StoredFee[] = [];
export let payouts: Payout[] = [];
export let transfers: TransferDetail[] = [];
let sales: BookRow[] = [];
export let cycles = new Map<string, { cycle: VatCycle; confirmed: boolean }>();
export let filings = new Map<string, Filing[]>();
export let invoices = new Map<string, number>();

const TYPES: Array<
  [
    provider: 'amazon' | 'ebay',
    code: string,
    label: string,
    treatment: FeeType['treatment'],
    incl: boolean | null,
  ]
> = [
  ['amazon', 'Commission', 'Referral fee', 'uk_vat', false],
  ['amazon', 'FBAPerUnitFulfillmentFee', 'FBA fulfilment fee', 'uk_vat', false],
  ['amazon', 'Subscription', 'Professional selling plan', 'reverse_charge', null],
  ['amazon', 'ServiceFeeRegulatory', 'Service fee regulatory', null, null],
  ['amazon', 'DigitalServicesFee', 'Digital services fee', null, null],
  ['ebay', 'FINAL_VALUE_FEE', 'Final value fee', 'uk_vat', true],
  ['ebay', 'AD_FEE', 'Promoted listings fee', 'uk_vat', true],
  ['ebay', 'INTERNATIONAL_FEE', 'International fee', 'no_vat', null],
  ['ebay', 'REGULATORY_OPERATING_FEE', 'Regulatory operating fee', null, null],
];
const typeId = (code: string) => uid(`fee_type_${code}`);
const orderRef = (provider: string, n: number) =>
  provider === 'amazon'
    ? `204-${String(4_000_000 + n * 7_919).slice(0, 7)}-${String(1_000_000 + n * 3_571).slice(0, 7)}`
    : `12-${String(10_000 + (n % 80_000))}-${String(20_000 + ((n * 13) % 70_000))}`;

const monthStart = (back: number) => addMonths(`${todayLondon().slice(0, 7)}-01`, -back);

/** What a stored fee counts as under the type's treatment today (FEE-2, FEE-3). */
export function feeView(f: StoredFee): ChannelFee {
  const type = feeTypes.find((t) => t.id === f.type_id) as FeeType;
  const { given, charged_pence: charged, ...stored } = f;
  const rest: Omit<typeof stored, 'type_id'> & { type_id?: string } = { ...stored };
  delete rest.type_id;
  const base = {
    ...rest,
    fee_type: { id: type.id, provider: type.provider, code: type.code, label: type.label },
    treatment: type.treatment,
    vat_source: given ? 'channel' : type.treatment === null ? 'undecided' : 'derived',
  } as const;
  if (given || (type.treatment === 'uk_vat' && type.amount_includes_vat === false)) {
    const vat = third(charged);
    return {
      ...base,
      net_pence: charged,
      vat_pence: vat,
      gross_pence: charged + vat,
      reverse_charge_vat_pence: 0,
    };
  }
  if (type.treatment === 'uk_vat') {
    const vat = Math.round(charged / 6);
    return {
      ...base,
      net_pence: charged - vat,
      vat_pence: vat,
      gross_pence: charged,
      reverse_charge_vat_pence: 0,
    };
  }
  return {
    ...base,
    net_pence: charged,
    vat_pence: 0,
    gross_pence: charged,
    reverse_charge_vat_pence: type.treatment === 'reverse_charge' ? third(charged) : 0,
  };
}
export const fees = (): ChannelFee[] => storedFees.map(feeView);

export function lineSums(lines: TransferLine[]) {
  const groups = (['standard', 'zero', 'internal'] as const).flatMap((vat_treatment) => {
    const net = lines
      .filter((l) => l.vat_treatment === vat_treatment)
      .reduce((s, l) => s + l.net_pence, 0);
    return net === 0
      ? []
      : [
          {
            vat_treatment,
            net_pence: net,
            vat_pence: vat_treatment === 'standard' ? third(net) : 0,
          },
        ];
  });
  const net_pence = groups.reduce((s, g) => s + g.net_pence, 0);
  const vat_pence = groups.reduce((s, g) => s + g.vat_pence, 0);
  return { vat_groups: groups, net_pence, vat_pence, gross_pence: net_pence + vat_pence };
}

function seedFees(): void {
  const r = rng(1701);
  feeTypes = TYPES.map(([provider, code, label, treatment, incl]) => ({
    id: typeId(code),
    provider,
    code,
    label,
    treatment,
    amount_includes_vat: incl,
    decided_by: treatment === null ? null : code === 'AD_FEE' ? 'admin' : 'default',
    decided_at: code === 'AD_FEE' ? ago(20 * DAY) : null,
    fee_count: 0,
    gross_pence: 0,
    last_charged_on: null,
  }));
  const today = todayLondon();
  storedFees = Array.from({ length: 200 }, (_, i): StoredFee => {
    const account = accountOf(FEE_ACCOUNTS[i % 3] as string) as (typeof accounts)[number];
    const ofChannel = TYPES.filter((t) => t[0] === account.channel);
    const first = ofChannel[0] as (typeof TYPES)[number];
    const type = r.chance(0.62) ? first : r.pick(ofChannel);
    const daysAgo = Math.floor((i / 200) * 400);
    const perOrder = !['Subscription', 'DigitalServicesFee', 'REGULATORY_OPERATING_FEE'].includes(
      type[1],
    );
    const back = i % 17 === 5;
    const net = r.int(4_000, 26_000) * (back ? -1 : 1);
    const charged_on = addDays(today, -daysAgo);
    return {
      id: uid(`fee_${String(i)}`),
      company_id: account.companyId,
      channel_account_id: account.id,
      type_id: typeId(type[1]),
      given: account.channel === 'amazon' && type[1] === 'Commission' && i % 4 !== 1,
      charged_pence: net,
      transaction_ref: `TX-${String(700_000 + i * 131)}`,
      order: perOrder
        ? {
            id: i % 9 === 4 ? null : uid(`order_${String(i)}`),
            order_ref: orderRef(account.channel, i),
          }
        : null,
      charged_on,
      counted_on: null,
      net_pence: 0,
      vat_pence: 0,
      gross_pence: 0,
      reverse_charge_vat_pence: 0,
    };
  });
  // VQ-3: two fees of a filed quarter that arrived after it was filed.
  for (const [n, f] of storedFees
    .filter((x) => x.company_id === 'co_1' && x.charged_on < quarterOf(-3).to)
    .slice(0, 2)
    .entries())
    f.counted_on = addDays(quarterOf(-1).from, n);
}

/** The calendar quarter `n` quarters from the current one, as VAT stagger 1 has them. */
export function quarterOf(n: number): { from: string; to: string } {
  const today = todayLondon();
  const month = Math.floor((Number(today.slice(5, 7)) - 1) / 3) * 3 + 1;
  const from = addMonths(`${today.slice(0, 4)}-${String(month).padStart(2, '0')}-01`, n * 3);
  return { from, to: addDays(addMonths(from, 3), -1) };
}

function seedSales(): void {
  const r = rng(1702);
  const today = todayLondon();
  sales = [];
  const size: Record<string, number> = { ca_1: 1.6, ca_2: 0.8, ca_3: 0.7, ca_4: 0.3, ca_5: 0.08 };
  let n = 0;
  for (let back = 0; back < MONTHS_BACK; back++)
    for (const a of accounts) {
      const scale = size[a.id];
      if (scale === undefined) continue;
      for (let i = 0; i < 9; i++) {
        const day = addDays(monthStart(back), i * 3 + r.int(0, 2));
        if (day > today) continue;
        n += 1;
        const rate = r.chance(0.8) ? 2_000 : r.chance(0.5) ? 500 : r.chance(0.7) ? 0 : null;
        const net = Math.round(r.int(90_000, 210_000) * scale);
        const vat = Math.round((net * (rate ?? 0)) / 10_000);
        const id = uid(`sale_${String(n)}`);
        const row: BookRow = {
          id,
          company_id: a.companyId,
          channel_account_id: a.id,
          source: { kind: 'order', id: uid(`order_s${String(n)}`) },
          reference: orderRef(a.channel, n + 400),
          label:
            rate === null
              ? 'Sale without VAT'
              : `Sale at ${rate === 0 ? '0' : String(rate / 100)}%`,
          dated_on: day,
          counted_on: null,
          net_pence: net,
          vat_pence: vat,
          amount_pence: 0,
          derived: false,
          vat_line:
            rate === null ? 'sales_net_no_vat' : rate === 0 ? 'sales_net_zero' : 'sales_vat',
          rate_bp: rate ? rate : null,
          pnl_line: 'sales',
          pnl_pence: net,
          category_id: null,
        };
        sales.push(row);
        const side = (
          key: string,
          kind: FigureRow['source']['kind'],
          label: string,
          line: PnlRowsLine,
          pence: number,
          account: boolean,
        ): BookRow => ({
          ...row,
          id: `${id}-${key}`,
          source: { kind, id: kind === 'order' ? row.source.id : uid(`${key}_${String(n)}`) },
          reference: kind === 'label' ? null : row.reference,
          channel_account_id: account ? a.id : null,
          label,
          net_pence: pence,
          vat_pence: 0,
          vat_line: null,
          rate_bp: null,
          pnl_line: line,
          pnl_pence: pence,
        });
        sales.push(
          side('cogs', 'order', 'Cost of the items sold', 'cogs', Math.round(net * 0.46), true),
        );
        sales.push(
          side(
            'label',
            'label',
            r.chance(0.7) ? 'Evri label' : 'DPD label',
            'labels',
            Math.round(net * 0.07),
            false,
          ),
        );
        if (i === 4) {
          const back20 = -Math.round(net * 0.3);
          sales.push({
            ...side('refund', 'refund', 'Refund', 'refunds', back20, true),
            vat_pence: Math.round((back20 * (rate ?? 0)) / 10_000),
            vat_line: rate ? 'refunds_vat' : null,
          });
        }
      }
    }
}

function seedPayouts(): void {
  const r = rng(1703);
  const today = todayLondon();
  payouts = Array.from({ length: 30 }, (_, i): Payout => {
    const account = accountOf(FEE_ACCOUNTS[i % 3] as string) as (typeof accounts)[number];
    const to = addDays(today, -Math.floor(i / 3) * 14 - 2);
    const state = i === 0 ? 'open' : i === 1 ? 'on_its_way' : i === 5 ? 'failed' : 'paid';
    const gross = r.int(220_000, 940_000);
    const refunds = -Math.round(gross * 0.03);
    const feesPence = -Math.round(gross * 0.17);
    const reserves = i % 6 === 3 ? -25_000 : i % 6 === 0 && i > 0 ? 25_000 : 0;
    const other = i % 7 === 2 ? 1_840 : 0;
    const unexplained = i === 8 ? 120 : 0;
    return {
      id: uid(`payout_${String(i)}`),
      company_id: account.companyId,
      channel_account_id: account.id,
      payout_ref: `${account.channel === 'amazon' ? 'AMZ' : 'EB'}-${String(880_000 - i * 977)}`,
      state,
      period_from: addDays(to, -13),
      period_to: state === 'open' ? null : to,
      paid_on: state === 'paid' ? addDays(to, 2) : null,
      gross_sales_pence: gross,
      refunds_pence: refunds,
      fees_pence: feesPence,
      fee_vat_pence: Math.round(feesPence / 6),
      reserves_pence: reserves,
      other_pence: other,
      unexplained_pence: unexplained,
      net_paid_pence: gross + refunds + feesPence + reserves + other + unexplained,
    };
  });
}

/** The rows of a payout: they add up to its figures, less what the channel did not explain. */
export function payoutRows(p: Payout): PayoutRow[] {
  const at = Number(p.payout_ref.split('-')[1]);
  const amazon = p.payout_ref.startsWith('AMZ');
  const split = (total: number, parts: number, kind: PayoutRow['kind'], label: string) =>
    Array.from({ length: total === 0 ? 0 : parts }, (_, i): PayoutRow => {
      const each = Math.trunc(total / parts);
      const n = at + i * 11;
      return {
        id: `${p.id}-${kind}-${String(i)}`,
        kind,
        label,
        order:
          kind === 'sale' || kind === 'refund' || kind === 'fee'
            ? {
                id: i % 7 === 6 ? null : uid(`order_p${String(n)}`),
                order_ref: orderRef(amazon ? 'amazon' : 'ebay', n),
              }
            : null,
        posted_on: addDays(p.period_from ?? todayLondon(), i % 13),
        amount_pence: i === 0 ? total - each * (parts - 1) : each,
      };
    });
  return [
    ...split(p.gross_sales_pence, 34, 'sale', 'Sale'),
    ...split(p.refunds_pence, 2, 'refund', 'Refund'),
    ...split(p.fees_pence, 34, 'fee', amazon ? 'Referral fee' : 'Final value fee'),
    ...split(
      p.reserves_pence,
      1,
      'reserve',
      p.reserves_pence < 0 ? 'Reserve held' : 'Reserve released',
    ),
    ...split(p.other_pence, 1, 'other', 'Reimbursement'),
  ].sort((a, b) => b.posted_on.localeCompare(a.posted_on));
}

function seedTransfers(): void {
  const make = (
    key: string,
    over: Partial<TransferDetail> & Pick<TransferDetail, 'lines' | 'transfer_date'>,
    history: TransferDetail['history'],
  ): TransferDetail => {
    const version = history[0]?.version ?? 1;
    const at = history.at(-1)?.at ?? ago(DAY);
    const state = over.state ?? 'posted';
    return {
      id: uid(`transfer_${key}`),
      reference:
        state === 'draft' || state === 'dismissed' ? null : `ICT-2026-${key.padStart(4, '0')}`,
      state,
      from_company_id: 'co_1',
      to_company_id: 'co_2',
      type: 'fulfilment_service',
      description: 'Packing and storage for the month',
      version,
      created_at: at,
      updated_at: history[0]?.at ?? at,
      ...lineSums(over.lines),
      pdf_versions:
        state === 'draft' || state === 'dismissed'
          ? []
          : Array.from({ length: version }, (_, i) => ({ version: version - i, created_at: at })),
      history,
      ...over,
    };
  };
  const step = (
    action: TransferDetail['history'][number]['action'],
    version: number,
    days: number,
    reason: string | null = null,
    changes: TransferDetail['history'][number]['changes'] = [],
    by: string | null = 'Sam Admin',
  ) => ({ at: ago(days * DAY), action, version, user_name: by, reason, changes });
  const line = (
    description: string,
    net_pence: number,
    vat_treatment: TransferLine['vat_treatment'],
  ): TransferLine => ({ description, net_pence, vat_treatment });
  const lastQuarter = quarterOf(-1);
  const today = todayLondon();
  transfers = [
    ...Array.from({ length: 6 }, (_, i) => {
      const days = 400 + i * 30;
      return make(
        String(100 + i),
        {
          transfer_date: addDays(today, -days),
          description: 'Storage for ' + addDays(today, -days).slice(0, 7),
          lines: [line('Storage', 12_000, 'internal')],
        },
        [step('created', 1, days)],
      );
    }),
    make(
      '7',
      {
        state: 'draft',
        type: 'stock_recharge',
        transfer_date: addDays(monthStart(0), -1),
        description: 'Stock sold by Harbour Goods, bought by Northfield Trading',
        lines: [line('Cost of the items sold last month', 184_260, 'internal')],
      },
      [step('suggested', 1, 3, null, [], null)],
    ),
    make(
      '6',
      {
        transfer_date: addDays(today, -6),
        lines: [
          line('Packing, 412 parcels', 82_400, 'standard'),
          line('Printed inserts', 6_250, 'zero'),
          line('Share of the insurance', 11_900, 'internal'),
        ],
      },
      [step('created', 1, 6)],
    ),
    make(
      '5',
      {
        type: 'overhead_recharge',
        transfer_date: addDays(today, -31),
        description: 'Rent and electricity, shared unit',
        lines: [
          line('Rent, one third', 61_667, 'standard'),
          line('Electricity', 9_120, 'standard'),
        ],
      },
      [
        step('edited', 3, 12, 'The electricity bill was corrected by the supplier', [
          { field: 'net_pence', before: '71667', after: '70787' },
        ]),
        step('edited', 2, 20, 'Rent share agreed as one third', [
          { field: 'description', before: 'Rent', after: 'Rent and electricity, shared unit' },
        ]),
        step('created', 1, 31),
      ],
    ),
    make(
      '4',
      {
        to_company_id: 'co_3',
        type: 'stock_recharge',
        transfer_date: addDays(lastQuarter.from, 40),
        description: 'Opening stock for Kestrel Home',
        lines: [line('Opening stock, 3 pallets', 1_240_000, 'standard')],
      },
      [step('created', 1, 100)],
    ),
    make(
      '3',
      {
        state: 'deleted',
        transfer_date: addDays(today, -45),
        lines: [line('Packing, entered twice', 82_400, 'standard')],
      },
      [
        step('deleted', 2, 40, 'Entered twice by mistake for the same month'),
        step('created', 1, 45),
      ],
    ),
    make(
      '2',
      {
        state: 'dismissed',
        to_company_id: 'co_3',
        type: 'stock_recharge',
        transfer_date: addDays(monthStart(1), -1),
        description: 'Stock sold by Kestrel Home, bought by Northfield Trading',
        lines: [line('Cost of the items sold', 12_480, 'internal')],
      },
      [step('dismissed', 1, 33), step('suggested', 1, 34, null, [], null)],
    ),
  ];
}

export function resetFigures(): void {
  seedFees();
  seedSales();
  seedPayouts();
  seedTransfers();
  cycles = new Map([
    ['co_1', { cycle: 'stagger_1', confirmed: true }],
    ['co_2', { cycle: 'stagger_1', confirmed: false }],
    ['co_3', { cycle: 'stagger_1', confirmed: true }],
  ]);
  filings = new Map();
  invoices = new Map();
}

const costRow = (
  over: Partial<BookRow> & Pick<BookRow, 'id' | 'company_id' | 'source' | 'dated_on'>,
): BookRow => ({
  channel_account_id: null,
  reference: null,
  label: '',
  counted_on: null,
  net_pence: 0,
  vat_pence: 0,
  amount_pence: 0,
  derived: false,
  vat_line: null,
  rate_bp: null,
  pnl_line: null,
  pnl_pence: 0,
  category_id: null,
  ...over,
});

/** Every row of the books as it counts today: decisions, transfers and expenses change it at once. */
export function books(): BookRow[] {
  const out = [...sales];
  for (const f of fees()) {
    const row = costRow({
      id: f.id,
      company_id: f.company_id,
      channel_account_id: f.channel_account_id,
      source: { kind: 'channel_fee', id: f.id },
      reference: f.order?.order_ref ?? f.transaction_ref,
      label: f.fee_type.label,
      dated_on: f.charged_on,
      counted_on: f.counted_on,
      net_pence: f.net_pence,
      vat_pence: f.vat_pence,
      derived: f.vat_source === 'derived',
      vat_line: f.vat_pence === 0 ? null : 'fees_vat',
      pnl_line: 'channel_fees',
      pnl_pence: f.net_pence,
    });
    out.push(row);
    if (f.reverse_charge_vat_pence !== 0)
      for (const vat_line of ['reverse_charge_output_vat', 'reverse_charge_input_vat'] as const)
        out.push({
          ...row,
          id: `${f.id}-${vat_line}`,
          vat_pence: f.reverse_charge_vat_pence,
          vat_line,
          pnl_line: null,
          pnl_pence: 0,
        });
  }
  for (const t of transfers) {
    if (t.state !== 'posted') continue;
    const stock = t.type === 'stock_recharge';
    for (const out_ of [true, false]) {
      out.push(
        costRow({
          id: `${t.id}-${out_ ? 'out' : 'in'}`,
          company_id: out_ ? t.from_company_id : t.to_company_id,
          source: { kind: 'transfer', id: t.id },
          reference: t.reference,
          label: t.description,
          dated_on: t.transfer_date,
          net_pence: t.net_pence,
          vat_pence: t.vat_pence,
          vat_line:
            t.vat_pence === 0 ? null : out_ ? 'transfers_output_vat' : 'transfers_input_vat',
          pnl_line: stock
            ? out_
              ? 'stock_recharge_income'
              : 'stock_recharge_expense'
            : out_
              ? 'transfer_income'
              : 'transfer_expense',
          pnl_pence: t.net_pence,
        }),
      );
    }
  }
  const { expenses, payroll } = mockCosts();
  for (const e of expenses)
    out.push(
      costRow({
        id: e.id,
        company_id: e.company_id,
        source: { kind: 'expense', id: e.id },
        reference: e.invoice_number,
        label: `${e.supplier.name}, ${e.category.name}`,
        dated_on: e.invoice_date,
        net_pence: e.net_pence,
        vat_pence: e.vat_pence,
        vat_line: e.vat_pence === 0 ? null : 'expenses_vat',
        pnl_line: e.carrier_invoice
          ? 'carrier_invoices'
          : e.category.name === 'Stock purchases'
            ? 'stock_purchases'
            : 'expenses',
        pnl_pence: e.net_pence,
        category_id: e.category.id,
      }),
    );
  for (const p of payroll)
    out.push(
      costRow({
        id: p.id,
        company_id: p.company_id,
        source: { kind: 'payroll', id: p.id },
        reference: p.provider_reference,
        label: `Payroll for ${p.month.slice(5)}/${p.month.slice(0, 4)}`,
        dated_on: `${p.month}-28`,
        net_pence: p.total_cost_pence,
        pnl_line: 'payroll',
        pnl_pence: p.total_cost_pence,
      }),
    );
  for (const [key, difference] of invoiceDifferences()) {
    const [accountId, month] = key.split('|') as [string, string];
    out.push(
      costRow({
        id: `invoice-${key}`,
        company_id: accountOf(accountId)?.companyId ?? '',
        channel_account_id: accountId,
        source: { kind: 'channel_invoice', id: uid(`invoice_${key}`) },
        label: `VAT total of the invoice for ${month.slice(5)}/${month.slice(0, 4)}`,
        dated_on: addDays(addMonths(`${month}-01`, 1), -1),
        vat_pence: difference,
        vat_line: 'channel_invoices_vat',
      }),
    );
  }
  return out;
}

/** VAT counted per account and month of fees: `ca_1|2026-11`. */
export function countedByMonth(): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of fees()) {
    const key = `${f.channel_account_id}|${f.charged_on.slice(0, 7)}`;
    out.set(key, (out.get(key) ?? 0) + f.vat_pence);
  }
  return out;
}
function invoiceDifferences(): Array<[string, number]> {
  const counted = countedByMonth();
  return [...invoices].flatMap(([key, vat]) => {
    const d = vat - (counted.get(key) ?? 0);
    return d === 0 ? [] : [[key, d] as [string, number]];
  });
}
