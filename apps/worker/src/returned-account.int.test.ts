import { randomUUID } from 'node:crypto';
import {
  Notifier,
  pence,
  VAT_CLAIMABLE_LINES,
  VAT_NET_LINES,
  VAT_PAYABLE_LINES,
  type DayRange,
  type TenantContext,
} from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  CatalogueRepository,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  FinanceFigureRepository,
  migrateMain,
  NotificationRepository,
  OrderIngest,
  OrderReads,
  OutboundWriteRepository,
  ProfitRepository,
  StockEngine,
  SyncCursorRepository,
  Tenancy,
  type IncomingOrder,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import { AccessTokenCache, ProviderHttp, type SyncPorts } from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gateAmazonAccounts } from './amazon.ts';
import { financeReadHandler } from './channel-finance.ts';

type Provider = 'amazon' | 'ebay';
const PROVIDERS: readonly Provider[] = ['amazon', 'ebay'];
/** What a deletion keeps by law and names its seller account. */
const MOVED = [
  'orders',
  'channel_entries',
  'channel_payouts',
  'channel_invoice_vat',
  'channel_vat_settings',
] as const;
const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
const at = (day: string, time = '09:00') => new Date(`${day}T${time}:00.000Z`);

const Q3: DayRange = { from: '2026-07-01', to: '2026-09-30' };
const Q4: DayRange = { from: '2026-10-01', to: '2026-12-31' };
const [CONNECTED, FILED, LEFT, DAY10, BACK, LATER, END] = [
  at('2026-10-20'),
  at('2026-10-25'),
  at('2026-11-01'),
  at('2026-11-11'),
  at('2026-11-20'),
  at('2026-12-10'),
  at('2026-12-15'),
];

// ---- What the channel says -------------------------------------------------------------------------

interface Money {
  id: string;
  day: string;
  /** Pence: what the buyer paid (or got back), and the fee on it. */
  sale?: number;
  fee: number;
  order?: string;
  payout: string;
}
interface Payout {
  id: string;
  from: string;
  /** The day it closed and was paid. */
  to: string;
}

/**
 * One seller's quarter and a half. The first read is on 20/10, the seller is away from 01/11 to
 * 20/11, and the read on 20/11 asks for the 90 days since 22/08.
 */
const MONEY: readonly Money[] = [
  { id: 'T1', day: '2026-07-29', sale: 1_800, fee: 270, order: 'OLD', payout: 'P1' },
  { id: 'T2', day: '2026-08-31', sale: 2_400, fee: 360, order: 'FILED', payout: 'P2' },
  // No order: a monthly charge, in the filed quarter.
  { id: 'T3', day: '2026-09-10', fee: 3_000, payout: 'P2' },
  { id: 'T4', day: '2026-09-16', sale: 2_400, fee: 361, order: 'REFUNDED', payout: 'P2' },
  { id: 'T5', day: '2026-10-02', sale: -600, fee: -90, order: 'REFUNDED', payout: 'P3' },
  { id: 'T6', day: '2026-10-12', fee: 3_000, payout: 'P3' },
  // While the seller was away: an order, a refund, a charge without an order.
  { id: 'T7', day: '2026-11-03', sale: 3_600, fee: 541, order: 'OPEN', payout: 'P3' },
  { id: 'T8', day: '2026-11-05', sale: -480, fee: -72, order: 'REFUNDED', payout: 'P3' },
  { id: 'T9', day: '2026-11-10', fee: 3_100, payout: 'P4' },
  { id: 'T10', day: '2026-11-08', sale: 1_200, fee: 180, order: 'AWAY', payout: 'P4' },
  { id: 'T11', day: '2026-12-02', sale: 1_250, fee: 187, order: 'NEW', payout: 'P5' },
];
const PAYOUTS: readonly Payout[] = [
  { id: 'P1', from: '2026-07-20', to: '2026-08-20' },
  { id: 'P2', from: '2026-08-24', to: '2026-09-28' },
  // Open when the seller left, paid while they were away.
  { id: 'P3', from: '2026-09-28', to: '2026-11-06' },
  { id: 'P4', from: '2026-11-06', to: '2026-11-18' },
  { id: 'P5', from: '2026-11-18', to: '2026-12-05' },
];

const pounds = (n: number) => ({ currencyCode: 'GBP', currencyAmount: n / 100 });
const gbp = (n: number) => ({ value: (n / 100).toFixed(2), currency: 'GBP' });
const iso = (day: string) => at(day).toISOString();

function financesOn(provider: Provider, now: Date, ref: (order: string) => string) {
  const known = MONEY.filter((m) => at(m.day) <= now);
  const closed = (p: Payout) => at(p.to) <= now;
  const total = (p: Payout) =>
    known.filter((m) => m.payout === p.id).reduce((n, m) => n + (m.sale ?? 0) - m.fee, 0);
  const paid = (m: Money) => PAYOUTS.some((p) => p.id === m.payout && closed(p));
  if (provider === 'amazon') {
    return {
      transactions: known.map((m) => ({
        transactionId: m.id,
        transactionStatus: 'RELEASED',
        transactionType: m.sale === undefined ? 'ServiceFee' : m.sale < 0 ? 'Refund' : 'Shipment',
        postedDate: iso(m.day),
        totalAmount: pounds((m.sale ?? 0) - m.fee),
        relatedIdentifiers: [
          { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: m.payout },
          ...(m.order === undefined
            ? []
            : [{ relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: ref(m.order) }]),
        ],
        breakdowns: [
          {
            breakdownType: 'Expenses',
            breakdownAmount: pounds(-m.fee),
            breakdowns: [
              {
                breakdownType: m.sale === undefined ? 'Subscription' : 'Commission',
                breakdownAmount: pounds(-m.fee),
                breakdowns: [],
              },
            ],
          },
        ],
      })),
      payouts: PAYOUTS.filter((p) => at(p.from) <= now).map((p) => ({
        FinancialEventGroupId: p.id,
        ProcessingStatus: closed(p) ? 'Closed' : 'Open',
        ...(closed(p) ? { FundTransferStatus: 'Succeeded', FundTransferDate: iso(p.to) } : {}),
        OriginalTotal: { CurrencyCode: 'GBP', CurrencyAmount: total(p) / 100 },
        FinancialEventGroupStart: iso(p.from),
        ...(closed(p) ? { FinancialEventGroupEnd: iso(p.to) } : {}),
      })),
    };
  }
  return {
    transactions: known.map((m) => {
      const base = {
        transactionId: m.id,
        transactionStatus: paid(m) ? 'PAYOUT' : 'FUNDS_AVAILABLE_FOR_PAYOUT',
        ...(paid(m) ? { payoutId: m.payout } : {}),
        transactionDate: iso(m.day),
      };
      if (m.sale === undefined)
        return {
          ...base,
          transactionType: 'NON_SALE_CHARGE',
          bookingEntry: 'DEBIT',
          amount: gbp(m.fee),
          feeType: 'AD_FEE',
        };
      const fee = Math.abs(m.fee);
      return {
        ...base,
        transactionType: m.sale < 0 ? 'REFUND' : 'SALE',
        bookingEntry: m.sale < 0 ? 'DEBIT' : 'CREDIT',
        amount: gbp(Math.abs(m.sale) - fee),
        totalFeeAmount: gbp(fee),
        orderId: ref(m.order ?? ''),
        orderLineItems: [
          {
            lineItemId: 'L-1',
            marketplaceFees: [{ feeType: 'FINAL_VALUE_FEE', amount: gbp(fee) }],
          },
        ],
      };
    }),
    payouts: PAYOUTS.filter(closed).map((p) => ({
      payoutId: p.id,
      payoutStatus: 'SUCCEEDED',
      payoutDate: iso(p.to),
      amount: gbp(total(p)),
    })),
  };
}

const MUG = 'MUG-1';
const order = (id: string, placed: string, over: Partial<IncomingOrder> = {}): IncomingOrder => ({
  externalId: id,
  rawStatus: 'Shipped',
  state: 'dispatched',
  updatedAt: at(placed, '15:00'),
  placedAt: at(placed),
  paidAt: at(placed, '09:05'),
  shipBy: null,
  dispatchedAt: at(placed, '15:00'),
  deliveredAt: null,
  cancelledAt: null,
  discount: pence(0n),
  shipping: pence(0n),
  channelTotal: null,
  shipToCountry: 'GB',
  fba: false,
  cancelRequested: false,
  lines: [{ lineId: 'L1', sku: MUG, quantity: 2, title: 'Mug', linePrice: pence(2_400n) }],
  refunds: [],
  pii: { kind: 'none' },
  ...over,
});
const refund = (id: string, day: string, amount: bigint) => ({
  refundId: id,
  refundedAt: at(day),
  amount: pence(amount),
  lines: null,
});

/** The orders the channel lists on a day: those of the last 90 days, each as it is then. */
function ordersOn(now: Date, ref: (order: string) => string): IncomingOrder[] {
  const was = (day: string) => at(day) <= now;
  const waiting = {
    rawStatus: 'Unshipped',
    state: 'awaiting_dispatch',
    dispatchedAt: null,
  } as const;
  const all = [
    order(ref('OLD'), '2026-07-28'),
    order(ref('FILED'), '2026-08-30'),
    order(ref('REFUNDED'), '2026-09-15', {
      refunds: [
        ...(was('2026-10-02') ? [refund('R1', '2026-10-02', 600n)] : []),
        ...(was('2026-11-05') ? [refund('R2', '2026-11-05', 480n)] : []),
      ],
      updatedAt: was('2026-11-05') ? at('2026-11-05') : at('2026-10-02'),
    }),
    // Paid and waiting when the seller left; shipped while they were away.
    order(ref('OPEN'), '2026-10-18', {
      lines: [{ lineId: 'L1', sku: MUG, quantity: 3, title: 'Mug', linePrice: pence(3_600n) }],
      ...(was('2026-11-03')
        ? { updatedAt: at('2026-11-03'), dispatchedAt: at('2026-11-03') }
        : { ...waiting, updatedAt: at('2026-10-18', '09:05') }),
    }),
    // Not paid when the seller left: paid later, with one more line.
    order(ref('CHANGED'), '2026-10-19', {
      ...(was('2026-11-04')
        ? {
            updatedAt: at('2026-11-04', '15:00'),
            paidAt: at('2026-11-04'),
            dispatchedAt: at('2026-11-04', '15:00'),
            lines: [
              { lineId: 'L1', sku: MUG, quantity: 2, title: 'Mug', linePrice: pence(2_400n) },
              { lineId: 'L2', sku: null, quantity: 1, title: 'Gift', linePrice: pence(330n) },
            ],
          }
        : {
            ...waiting,
            state: 'pending_payment' as const,
            paidAt: null,
            updatedAt: at('2026-10-19', '09:05'),
          }),
    }),
    order(ref('CANCELLED'), '2026-10-17', {
      ...(was('2026-11-02')
        ? {
            rawStatus: 'Cancelled',
            state: 'cancelled' as const,
            dispatchedAt: null,
            cancelledAt: at('2026-11-02'),
            updatedAt: at('2026-11-02'),
          }
        : { ...waiting, updatedAt: at('2026-10-17', '09:05') }),
    }),
    order(ref('AWAY'), '2026-11-07', {
      lines: [{ lineId: 'L1', sku: MUG, quantity: 1, title: 'Mug', linePrice: pence(1_200n) }],
    }),
    order(ref('NEW'), '2026-12-01', {
      lines: [{ lineId: 'L1', sku: MUG, quantity: 1, title: 'Mug', linePrice: pence(1_250n) }],
    }),
  ];
  const back = now.getTime() - 90 * 86_400_000;
  return all.filter((o) => o.placedAt <= now && o.placedAt.getTime() >= back);
}

// ---- The test --------------------------------------------------------------------------------------

/**
 * T-2106: a seller account that was deleted (Amazon after day 10, eBay after a termination) and
 * connected again inside 90 days. The new account reads the same orders and the same money, which
 * the deletion kept by law. The books must be those of a seller who never left, to the penny.
 */
describe('a seller account that was deleted and connected again (T-2106)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let finance: ChannelFinanceRepository;
  let figures: FinanceFigureRepository;
  let amazon: AmazonAccountRepository;
  let accounts: ChannelAccountRepository;
  let catalogue: CatalogueRepository;
  let cursors: SyncCursorRepository;
  let credentials: AccountCredentials;
  let ingest: OrderIngest;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let signingKey: Secret;
  let mockUrl = '';
  let clock = CONNECTED;
  const mock = buildMockServer(logger, new ScenarioStore());
  const app = {
    clientId: new Secret('synthetic-client-id'),
    clientSecret: new Secret('synthetic-client-secret'),
  };
  const ebayAdapter = () => createEbayAdapter({ http, ...app, pageSize: 50 });

  interface World {
    ctx: TenantContext;
    company: string;
    by: { actor: { kind: 'user'; userId: string } };
    provider: Provider;
    ref: (order: string) => string;
  }
  interface Account {
    id: string;
    seller: string;
  }

  const world = async (provider: Provider): Promise<World> => {
    const [ws, company, userId, prefix] = [randomUUID(), randomUUID(), randomUUID(), '026'];
    await root.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Test Admin')`, [
      userId,
      `${userId}@example.test`,
    ]);
    await root.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Returned')`, [ws]);
    const ctx = { workspaceId: ws, companyIds: [company] };
    await addCompany(ws, company, 'Seller');
    await root.query(
      `INSERT INTO app.memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [ws, userId],
    );
    await catalogue.createSku(
      ctx,
      {
        sku: MUG,
        title: 'Mug',
        shortDescription: 'Mug',
        weightG: 300,
        vatType: 'standard',
        firstCogs: { cogsPence: pence(400n), effectiveFrom: '2026-01-01' },
      },
      null,
      CONNECTED,
    );
    const by = { actor: { kind: 'user' as const, userId } };
    return { ctx, company, by, provider, ref: (o) => `${prefix}-${o}` };
  };
  const addCompany = (ws: string, id: string, name: string) =>
    root.query(
      `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
         address_city, address_postcode) VALUES ($1, $2, $3, $4, '1 Road', 'Town', 'TE1 1ST')`,
      [id, ws, `${name} Ltd`, name],
    );

  const connect = async (w: World, when: Date, company = w.company): Promise<Account> => {
    clock = when;
    const id = randomUUID();
    await root.query(
      `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name,
         created_at) VALUES ($1, $2, $3, $4, 'Shop', $5)`,
      [id, w.ctx.workspaceId, company, w.provider, when],
    );
    const token = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    await tenancy.runWorkspace({ workspaceId: w.ctx.workspaceId }, async (c) => {
      await credentials.replace(c, id, w.provider, token);
      if (w.provider !== 'amazon') return;
      const sellingPartnerId = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
      await amazon.authorise(
        c,
        { channelAccountId: id, companyId: company, sellingPartnerId },
        when,
      );
      await amazon.confirm(c, id, when, when);
    });
    await catalogue.upsertDiscovered(
      w.ctx,
      id,
      w.provider,
      [
        {
          externalSku: MUG,
          externalId: `${MUG}-id`,
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      when,
    );
    return { id, seller: token.reveal() };
  };

  /** eBay ends every account that is there: archived at once, the data goes later. */
  const terminate = async (account: Account) => {
    await root.query('UPDATE app.channel_accounts SET archived_at = $2 WHERE id = $1', [
      account.id,
      LEFT,
    ]);
    await root.query(
      `INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
       VALUES ($1, $2, $1, $2::timestamptz + interval '10 days') ON CONFLICT (once) DO NOTHING`,
      [randomUUID(), LEFT],
    );
  };

  /** The account is disconnected and its data deleted, as the watch and the termination do it. */
  const leave = async (w: World, account: Account) => {
    clock = LEFT;
    await root.query('UPDATE app.channel_accounts SET archived_at = $2 WHERE id = $1', [
      account.id,
      LEFT,
    ]);
    if (w.provider === 'amazon') {
      expect(await amazon.startDeletion(w.ctx, account.id, 'disconnected', LEFT)).toBe(true);
      expect(await amazon.markDeleted(w.ctx, account.id, LEFT, DAY10)).toBe(true);
      await amazon.purge(w.ctx, account.id, DAY10);
      return;
    }
    await terminate(account);
    await accounts.purgeEbay(w.ctx, account.id, DAY10);
  };

  const readMoney = async (w: World, account: Account, when: Date) => {
    clock = when;
    const res = await fetch(`${mockUrl}/_mock/${w.provider}/finances`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: account.seller, ...financesOn(w.provider, when, w.ref) }),
    });
    expect(res.status).toBe(204);
    const handler = financeReadHandler({
      ports,
      amazon: () => Promise.resolve(createAmazonAdapter({ http, ...app })),
      ebay: () => Promise.resolve(ebayAdapter()),
      signingKey: () => Promise.resolve(signingKey),
      finance,
      notifier: ports.notifier,
      logger,
      sleep: () => Promise.resolve(),
    });
    return handler.prepare({
      jobId: randomUUID(),
      envelope: {
        workspace_id: w.ctx.workspaceId,
        channel_account_id: account.id,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'finance.read',
        payload: {},
      },
      payload: {},
      attempt: 1,
      progress: () => Promise.resolve(),
    });
  };
  /** As the order stream does it: the buyer's record is settled first, then the order is stored. */
  const readOrders = async (w: World, account: Account, when: Date) => {
    clock = when;
    const orders = ordersOn(when, w.ref);
    const { orders: known } = await ingest.piiState(
      w.ctx,
      account.id,
      orders.map((o) => o.externalId),
    );
    const ready = orders.map((o): IncomingOrder => {
      if (known.get(o.externalId)?.settled === true) return { ...o, pii: { kind: 'unchanged' } };
      if (o.state === 'pending_payment' || o.state === 'cancelled') return o;
      return { ...o, pii: { kind: 'stored', piiRef: randomUUID() } };
    });
    await tenancy.runWorkspace({ workspaceId: w.ctx.workspaceId }, async (c) => {
      for (const o of ready) await ingest.apply(c, account.id, [o]);
      await cursors.save(
        c,
        account.id,
        `${w.provider}.orders`,
        { cursorAt: when, overlap: [] },
        when,
      );
    });
  };
  const sync = async (w: World, account: Account, when: Date) => {
    await readOrders(w, account, when);
    expect(await readMoney(w, account, when)).toHaveProperty('read');
  };

  /** Everything the seller sees, without IDs: the two sellers are compared by it. */
  const books = async (w: World) => {
    clock = END;
    const all = { offset: 0, limit: 500 };
    const vatRows = async (range: DayRange) => {
      const rows: unknown[] = [];
      for (const line of [...VAT_PAYABLE_LINES, ...VAT_CLAIMABLE_LINES, ...VAT_NET_LINES]) {
        const r = await figures.vatRows(w.ctx, w.company, { ...range, line }, all);
        rows.push([
          line,
          r.sum,
          r.items
            .map((i) => [i.reference, i.label, i.datedOn, i.countedOn, i.net, i.vat].join('|'))
            .sort(),
        ]);
      }
      return rows;
    };
    const settlement = async (range: DayRange) => {
      const s = await figures.settlement(w.ctx, w.company, range);
      const { payable, claimable, checks } = s;
      return { figures: s.figures, payable, claimable, settlement: s.settlement, checks };
    };
    const year = { from: Q3.from, to: Q4.to };
    const asked = { range: year, before: { from: '2026-01-01', to: '2026-06-30' } };
    const profit = new ProfitRepository(db.db, { now: () => clock });
    const pnl = await figures.profitAndLoss(w.ctx, { ...year, companyId: w.company });
    const summary = await profit.summary(w.ctx, asked);
    const orders = await new OrderReads(db.db, { now: () => clock }).list(w.ctx, {}, all, 1_000);
    const fees = await finance.listFees(w.ctx, {}, all);
    const payouts = await finance.listPayouts(w.ctx, {}, all);
    return plain({
      filed: await settlement(Q3),
      filedRows: await vatRows(Q3),
      open: await settlement(Q4),
      openRows: await vatRows(Q4),
      pnl: { totals: pnl.totals, figures: pnl.figures.map((f) => [f.line, f.amount]) },
      profit: { current: summary.current, series: summary.series, signals: summary.signals },
      bySku: (await profit.breakdown(w.ctx, { ...asked, by: 'sku' })).map((r) => r.figures),
      orders: orders.items
        .map((o) => [o.orderRef, o.status, o.rawStatus, o.grossPence, o.itemCount].join('|'))
        .sort(),
      orderCount: orders.total,
      fees: fees.items
        .map((f) =>
          [f.feeType.code, f.order?.orderRef, f.chargedOn, f.countedOn, f.gross, f.vat].join('|'),
        )
        .sort(),
      payouts: payouts.items
        .map((p) => [p.payoutRef, p.state, p.net, p.unexplained].join('|'))
        .sort(),
    });
  };
  const plain = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? `${String(v)}p` : v)),
    );

  const file = async (w: World) => {
    clock = FILED;
    const seen = await figures.settlement(w.ctx, w.company, Q3);
    await figures.file(w.ctx, w.by, w.company, Q3, seen.figuresKey);
  };

  /** How many rows of each kind an account has. */
  const held = async (account: Account) => {
    const counts: Record<string, number> = {};
    for (const table of MOVED) {
      const { rows } = await root.query<{ n: number }>(
        `SELECT count(*)::integer AS n FROM app.${table} WHERE channel_account_id = $1`,
        [account.id],
      );
      counts[table] = rows[0]?.n ?? 0;
    }
    return counts;
  };

  /** The same seller with the same channel, once with the break and once without. */
  const both = async (
    provider: Provider,
    options: {
      more?: (w: World, account: Account) => Promise<unknown>;
      moneyFirst?: boolean;
    } = {},
  ) => {
    const [gone, stayed] = [await world(provider), await world(provider)];
    const [old, one] = [await connect(gone, CONNECTED), await connect(stayed, CONNECTED)];
    for (const [w, account] of [
      [gone, old],
      [stayed, one],
    ] as const) {
      await sync(w, account, CONNECTED);
      await file(w);
      await options.more?.(w, account);
    }
    await leave(gone, old);
    const back = await connect(gone, BACK);
    for (const [w, account] of [
      [gone, back],
      [stayed, one],
    ] as const) {
      if (options.moneyFirst === true) await readMoney(w, account, BACK);
      await sync(w, account, BACK);
      await sync(w, account, LATER);
    }
    return { gone, stayed, old, back };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    const now = () => clock;
    tenancy = new Tenancy(db.db);
    finance = new ChannelFinanceRepository(db.db, { now });
    figures = new FinanceFigureRepository(db.db, { now });
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    accounts = new ChannelAccountRepository(db.db);
    catalogue = new CatalogueRepository(db.db);
    cursors = new SyncCursorRepository(db.db);
    const writes = new OutboundWriteRepository(db.db);
    const stock: StockEngine = new StockEngine(db.db, {
      pushes: { enqueue: (ctx, input) => writes.insert(ctx, input, clock) },
      notifier: {
        raise: () => Promise.resolve({ id: randomUUID(), created: true, reopened: false } as never),
        resolve: () => Promise.resolve(true),
      },
      demand: {
        lockOrders: (ctx, listingId) => ingest.lockOrders(ctx, listingId),
        openLines: (ctx, listingId) => ingest.openLines(ctx, listingId),
        markOversold: (ctx, orderLineId) => ingest.markOversold(ctx, orderLineId),
      },
      now,
    });
    ingest = new OrderIngest(db.db, {
      catalogue,
      stock,
      ports: {
        cancelPii: () => Promise.resolve(),
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: () => Promise.resolve(),
      },
      now,
    });
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: mockUrl });
    const keyring = parseKeyring('secrets', generateKekLine(1));
    const connections = new ConnectionRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({ keyring, logger, environment: 'mock' }),
    );
    ports = {
      tenancy,
      accounts: gateAmazonAccounts(connections, amazon),
      credentials,
      health: connections,
      notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      tokens: new AccessTokenCache(),
      governor: {
        admit: () => Promise.resolve({ ok: true as const, usageRecorded: false }),
        run: (_input, fn) => fn(),
      },
      now,
    };
    const adapter = ebayAdapter();
    signingKey = (await adapter.createSigningKey(await adapter.appToken())).secret;
  }, 300_000);

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  }, 60_000);

  it.each(PROVIDERS)(
    '[AMZ-13][EBAY-11][VAT-1][FEE-1][PRF-1] %s: every figure is that of a seller who never left, and a filed period does not move',
    async (provider) => {
      const { gone, stayed } = await both(provider);
      const [returned, never] = [await books(gone), await books(stayed)];
      expect(returned).toEqual(never);
      // The comparison is not of two empty books.
      expect(never).toMatchObject({ orderCount: 8 });

      // Opened again, the filed quarter still adds up to what was filed.
      const filed = (await figures.settlement(gone.ctx, gone.company, Q3)).figures;
      await figures.unlock(gone.ctx, gone.by, gone.company, Q3, 'To count it again');
      expect((await figures.settlement(gone.ctx, gone.company, Q3)).figures).toEqual(filed);
    },
    120_000,
  );

  it.each(PROVIDERS)(
    '[FIN-5][VAT-1][FEE-1] %s: what the seller set for the old account stays with its sales, also when the money is read before the orders',
    async (provider) => {
      const { gone, stayed, old } = await both(provider, {
        moneyFirst: true,
        more: async (w, account) => {
          await figures.setChannelVat(w.ctx, w.by, account.id, {
            accounting: 'marketplace_accounts_for_vat',
            from: '2026-10-18',
          });
          await finance.setInvoiceVat(w.ctx, w.by, {
            channelAccountId: account.id,
            month: '2026-10',
            vat: pence(700n),
          });
        },
      });
      expect(await books(gone)).toEqual(await books(stayed));
      expect(Object.values(await held(old))).toEqual(MOVED.map(() => 0));
    },
    120_000,
  );

  it('[AMZ-13][VAT-1] the seller comes back twice', async () => {
    const { gone, stayed, back } = await both('amazon');
    clock = LATER;
    await root.query('UPDATE app.channel_accounts SET archived_at = $2 WHERE id = $1', [
      back.id,
      LATER,
    ]);
    await amazon.startDeletion(gone.ctx, back.id, 'revoked', LATER);
    await amazon.markDeleted(gone.ctx, back.id, LATER, LATER);
    await amazon.purge(gone.ctx, back.id, LATER);
    const third = await connect(gone, END);
    await sync(gone, third, END);
    expect(await books(gone)).toEqual(await books(stayed));
  }, 120_000);

  it('[DEL-1][ORD-4] an order whose buyer was never stored takes the new account’s record; a deleted one stays deleted', async () => {
    const { gone, old, back } = await both('ebay');
    const { rows } = await root.query<{ ref: string; subject: string; account: string }>(
      `SELECT external_order_id AS ref, pii_subject AS subject, channel_account_id AS account
         FROM app.orders WHERE workspace_id = $1`,
      [gone.ctx.workspaceId],
    );
    expect(rows.every((o) => o.account === back.id)).toBe(true);
    const subject = (id: string) => rows.find((o) => o.ref === gone.ref(id))?.subject;
    // Not paid when the seller left, so nothing was kept of the buyer: DEL-1 asks for this name.
    expect(subject('CHANGED')).toBe(`${back.id}:${gone.ref('CHANGED')}`);
    expect(subject('FILED')).toBe(`${old.id}:${gone.ref('FILED')}`);
  }, 120_000);

  it.each(PROVIDERS)(
    '[TEN-3][VAT-1][FEE-1] %s: two sellers without an order number in common are never joined',
    async (provider) => {
      const w = await world(provider);
      const old = await connect(w, CONNECTED);
      await sync(w, old, CONNECTED);
      await leave(w, old);
      const before = await held(old);
      const other = { ...w, ref: (o: string) => `111-${o}` };
      const account = await connect(other, BACK);
      await sync(other, account, BACK);
      expect(await held(old)).toEqual(before);
      expect(await held(account)).toMatchObject({
        orders: 6,
        // Amazon also lists the one that is still open.
        channel_payouts: provider === 'amazon' ? 4 : 3,
      });
    },
    120_000,
  );

  it.each(PROVIDERS)(
    '[TEN-3][PL-3] %s: under another company of the workspace nothing is joined; each company has the order once',
    async (provider) => {
      const w = await world(provider);
      const old = await connect(w, CONNECTED);
      await sync(w, old, CONNECTED);
      await leave(w, old);
      const before = await held(old);
      const second = randomUUID();
      await addCompany(w.ctx.workspaceId, second, 'Second');
      const account = await connect(w, BACK, second);
      await sync(w, account, BACK);
      expect(await held(old)).toEqual(before);
      const { rows } = await root.query<{ company_id: string }>(
        'SELECT company_id FROM app.orders WHERE workspace_id = $1 AND external_order_id = $2',
        [w.ctx.workspaceId, w.ref('FILED')],
      );
      expect(rows.map((r) => r.company_id).sort()).toEqual([w.company, second].sort());
    },
    120_000,
  );

  it('[AMZ-13][TEN-1] an account whose data was not deleted is left alone, and a deletion that is not finished is waited for', async () => {
    const w = await world('amazon');
    const old = await connect(w, CONNECTED);
    await sync(w, old, CONNECTED);
    await root.query('UPDATE app.channel_accounts SET archived_at = $2 WHERE id = $1', [
      old.id,
      LEFT,
    ]);
    const before = await held(old);
    const account = await connect(w, BACK);
    await readOrders(w, account, BACK);
    expect(await held(old)).toEqual(before);

    const next = await world('amazon');
    const leaving = await connect(next, CONNECTED);
    await sync(next, leaving, CONNECTED);
    await amazon.startDeletion(next.ctx, leaving.id, 'revoked', LEFT);
    await amazon.markDeleted(next.ctx, leaving.id, LEFT, DAY10);
    const back = await connect(next, BACK);
    await expect(readOrders(next, back, BACK)).rejects.toThrow('still being deleted');
    expect((await held(back)).orders).toBe(0);
    await amazon.purge(next.ctx, leaving.id, DAY10);
    await readOrders(next, back, BACK);
    expect((await held(leaving)).orders).toBe(0);
  }, 120_000);

  it('[EBAY-11][TEN-1] an eBay account that a termination covers is waited for until its data is gone', async () => {
    const w = await world('ebay');
    const old = await connect(w, CONNECTED);
    await sync(w, old, CONNECTED);
    await terminate(old);
    const back = await connect(w, BACK);
    await expect(readOrders(w, back, BACK)).rejects.toThrow('still being deleted');
    expect((await held(back)).orders).toBe(0);
    await accounts.purgeEbay(w.ctx, old.id, DAY10);
    await readOrders(w, back, BACK);
    expect((await held(old)).orders).toBe(0);
  }, 120_000);

  it('[VAT-1][VQ-3] an invoice total of a filed month stays, also when both accounts have one', async () => {
    const w = await world('amazon');
    const old = await connect(w, CONNECTED);
    await sync(w, old, CONNECTED);
    const total = (account: Account, vat: bigint) =>
      finance.setInvoiceVat(w.ctx, w.by, {
        channelAccountId: account.id,
        month: '2026-09',
        vat: pence(vat),
      });
    await total(old, 900n);
    await leave(w, old);
    const back = await connect(w, BACK);
    await readMoney(w, back, BACK);
    await total(back, 800n);
    await file(w);
    const filed = (await figures.settlement(w.ctx, w.company, Q3)).figures;
    await readOrders(w, back, BACK);
    expect((await held(old)).orders).toBe(0);
    await figures.unlock(w.ctx, w.by, w.company, Q3, 'To count it again');
    expect((await figures.settlement(w.ctx, w.company, Q3)).figures).toEqual(filed);
  }, 120_000);

  it('[CAT-6][PRF-1][INV-3] the lines of a moved order follow the listings of the new account', async () => {
    const w = await world('amazon');
    const old = await connect(w, CONNECTED);
    const list = async (account: Account, sku: string, when: Date) => {
      await catalogue.upsertDiscovered(
        w.ctx,
        account.id,
        w.provider,
        [
          {
            externalSku: sku,
            externalId: `${sku}-id`,
            title: null,
            fulfilment: null,
            inventoryApi: null,
            quantity: null,
          },
        ],
        when,
      );
      const { rows } = await root.query<{ id: string }>(
        'SELECT id FROM app.listings WHERE channel_account_id = $1 AND external_sku = $2',
        [account.id, sku],
      );
      return rows[0]?.id ?? '';
    };
    const map = async (listing: string, skuId: string, when: Date) => {
      await catalogue.mapListing(w.ctx, listing, skuId, 'manual', null, when);
      return ingest.fillSnapshots(w.ctx, listing);
    };
    const { rows: skus } = await root.query<{ id: string }>(
      'SELECT id FROM app.master_skus WHERE workspace_id = $1',
      [w.ctx.workspaceId],
    );
    const mug = skus[0]?.id ?? '';
    const sold = order(w.ref('LINES'), '2026-10-15', {
      lines: ['BOTH', 'LATER', 'UNMAPPED', 'UNMAPPED-LATER'].map((sku) => ({
        lineId: sku,
        sku,
        quantity: 1,
        title: 'Mug',
        linePrice: pence(1_200n),
      })),
    });
    const read = (account: Account) =>
      tenancy.runWorkspace({ workspaceId: w.ctx.workspaceId }, (c) =>
        ingest.apply(c, account.id, [sold]),
      );
    const lines = async () => {
      const { rows } = await root.query<{ sku: string; account: string | null; cost: string }>(
        `SELECT l.external_sku AS sku, li.channel_account_id AS account, l.cogs_pence::text AS cost
           FROM app.order_lines l LEFT JOIN app.listings li ON li.id = l.listing_id
          WHERE l.workspace_id = $1 ORDER BY l.line_no`,
        [w.ctx.workspaceId],
      );
      return Object.fromEntries(rows.map((r) => [r.sku, [r.account, r.cost]]));
    };
    await list(old, 'UNMAPPED', CONNECTED);
    await list(old, 'UNMAPPED-LATER', CONNECTED);
    for (const sku of ['BOTH', 'LATER']) {
      const listing = await list(old, sku, CONNECTED);
      await map(listing, mug, CONNECTED);
    }
    await read(old);
    await leave(w, old);

    const back = await connect(w, BACK);
    const both = await list(back, 'BOTH', BACK);
    await map(both, mug, BACK);
    const unmapped = await list(back, 'UNMAPPED', BACK);
    await read(back);
    expect(await lines()).toMatchObject({
      BOTH: [back.id, '400'],
      UNMAPPED: [back.id, null],
      'UNMAPPED-LATER': [null, null],
    });
    // Mapped after the return, as a seller who never left would do it.
    expect(await map(unmapped, mug, BACK)).toEqual({ filled: 1 });
    expect(await map(await list(back, 'UNMAPPED-LATER', BACK), mug, BACK)).toEqual({ filled: 1 });
    // One that had its cost and was found again only now: a refund's goods can go back to it.
    await map(await list(back, 'LATER', BACK), mug, BACK);
    expect(await lines()).toEqual({
      BOTH: [back.id, '400'],
      LATER: [back.id, '400'],
      UNMAPPED: [back.id, '400'],
      'UNMAPPED-LATER': [back.id, '400'],
    });
  }, 120_000);

  it('[AD-6][PRF-2] an Ads profile of the old account counts the moved payouts as its own', async () => {
    const w = await world('amazon');
    const old = await connect(w, CONNECTED);
    await sync(w, old, CONNECTED);
    const profile = randomUUID();
    await root.query(
      `INSERT INTO app.ads_profiles (workspace_id, id, company_id, source, amazon_account_id,
         created_at, updated_at) VALUES ($1, $2, $3, 'csv', $4, now(), now())`,
      [w.ctx.workspaceId, profile, w.company, old.id],
    );
    await leave(w, old);
    const back = await connect(w, BACK);
    await readOrders(w, back, BACK);
    const { rows } = await root.query<{ id: string }>(
      'SELECT amazon_account_id AS id FROM app.ads_profile_sellers WHERE profile_id = $1',
      [profile],
    );
    expect(rows.map((r) => r.id)).toContain(back.id);
  }, 120_000);

  it('[TEN-1][VQ-3][VAT-5] a record changes its account in no other way', async () => {
    const w = await world('amazon');
    const old = await connect(w, CONNECTED);
    await sync(w, old, CONNECTED);
    await figures.setChannelVat(w.ctx, w.by, old.id, {
      accounting: 'marketplace_accounts_for_vat',
      from: '2026-10-18',
    });
    await finance.setInvoiceVat(w.ctx, w.by, {
      channelAccountId: old.id,
      month: '2026-10',
      vat: pence(700n),
    });
    const account = await connect(w, BACK);
    const as = async (workspaceId: string, statement: string, values: unknown[]) => {
      const client = new pg.Client(cluster.connection('ob_worker'));
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.workspace_id', $1, true), set_config('app.company_ids', $2, true),
                  set_config('app.account_rejoin', 'on', true)`,
          [workspaceId, `{${w.company}}`],
        );
        return await client.query(statement, values).then(
          (r) => r.rows[0] as unknown,
          (err: unknown) => (err as { code: string }).code,
        );
      } finally {
        await client.end();
      }
    };
    // Payouts say only what the channel says of them, so they have no guard of their own.
    for (const table of MOVED.filter((t) => t !== 'channel_payouts')) {
      const moved = `UPDATE app.${table} SET channel_account_id = $1 WHERE channel_account_id = $2`;
      expect(await as(w.ctx.workspaceId, moved, [account.id, old.id]), table).toBe('23514');
    }
    const rejoin = 'SELECT app.account_rejoin($1, $2, $3) AS moved';
    const refs = [w.ref('FILED')];
    // Not deleted; then deleted, and asked for by a stranger, without the number, and the wrong way.
    expect(await as(w.ctx.workspaceId, rejoin, [old.id, account.id, refs])).toBe('OBS01');
    await leave(w, old);
    expect(await as(randomUUID(), rejoin, [old.id, account.id, refs])).toBe('OBS01');
    expect(await as(w.ctx.workspaceId, rejoin, [account.id, old.id, refs])).toBe('OBS01');
    expect(await as(w.ctx.workspaceId, rejoin, [old.id, account.id, ['111-FILED']])).toEqual({
      moved: null,
    });
    expect(await as(w.ctx.workspaceId, rejoin, [old.id, account.id, refs])).toMatchObject({
      moved: { orders: 6 },
    });
  }, 120_000);
});
