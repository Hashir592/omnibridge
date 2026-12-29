import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractRoutes } from '@omnibridge/contract';
import { checkRaise, Notifier, pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  ExpenseImporter,
  PayrollRepository,
  ProfitRepository,
  RecurringRepository,
  AccessReviewRepository,
  AccountCredentials,
  AdsAccountRepository,
  AdsChangeRepository,
  AdsDraftRepository,
  AdsFigureRepository,
  AdsImportRepository,
  AdsRuleRepository,
  AdsWarehouse,
  AmazonAccountRepository,
  AmazonHealthRepository,
  AmazonInboxRepository,
  AmazonReviewRepository,
  AmazonAppCount,
  AppSecretStore,
  AuditLog,
  AuthStore,
  BulkConfirmationRepository,
  CatalogueRepository,
  ChannelAccountRepository,
  ChannelFinanceRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  EbaySigningKeyStore,
  CredentialRepository,
  DeletionLog,
  EbayFeedbackRepository,
  EbayInboxRepository,
  EbayStandardsRepository,
  ErasureRequestRepository,
  FileRepository,
  FinanceFigureRepository,
  FinanceRepository,
  ForecastRepository,
  InviteRepository,
  JobRecordRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  NoteRepository,
  NotificationRepository,
  RefundStock,
  ReminderRepository,
  OAuthStateRepository,
  OrderIngest,
  OrderReads,
  PlatformConsole,
  PlatformKeys,
  ShippingRepository,
  StockEngine,
  Tenancy,
  TransferRepository,
  UserRepository,
  WebsiteConnectionRepository,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { EncryptedLocalFileStore, FileKeyStore, signFileLink } from '@omnibridge/files';
import { createLogger } from '@omnibridge/logger';
import type { JobQueue } from '@omnibridge/queue';
import {
  platformHeaders,
  sessionHeaders,
  startRoleCluster,
  stubAuth,
  walkIsolation,
  walkPlatform,
  wholeTransactions,
  type RoleCluster,
} from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildWebApp } from './app.ts';

const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const MARKER = 'WSB-MARKER';
/** An Evri code of the documented form (EVRI-2); the walk never exchanges one for B. */
const EVRI_CODE = '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';
/** B's shipping rows (M12, T-1201): an Evri account, a bought label, its batch and parcel. */
const shipB: Record<'carrier' | 'batch' | 'shipment' | 'parcel', string> = {
  carrier: randomUUID(),
  batch: randomUUID(),
  shipment: randomUUID(),
  parcel: randomUUID(),
};
/** The seller of B's Amazon account (M18). */
const SELLER_B = 'A1WALKERSELLERB';
/** The token in the message address of that account (T-1803). */
const AMAZON_TOKEN_B = 'b'.repeat(32);
const PDF = Buffer.from('%PDF-1.7\n% synthetic marker file\n%%EOF\n');
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
/** T-1804 (TEN-2): Settings, Edit company, as its form sends it. */
const amazonThresholds = {
  order_defect_rate: { at_risk: 0.8, critical: 1 },
  late_shipment_rate: { at_risk: 3.2, critical: 4 },
  cancel_rate: { at_risk: 2, critical: 2.5 },
  valid_tracking_rate: { at_risk: 96, critical: 95 },
  policy_violations: { at_risk: 1, critical: 5 },
};

const companyEdit = {
  legal_name: 'A Trading Ltd',
  trading_name: 'A Trading',
  company_number: '01234567',
  vat_number: 'GB123456789',
  registered_address: {
    line1: '2 New Street',
    line2: 'Unit 2',
    city: 'Newtown',
    postcode: 'NE1 1ST',
    country: 'GB',
  },
  badge_colour: '#AA3300',
};

/** A whole website order (WEB-3) whose every free field carries the marker. */
const websiteOrder = (marker: string) => ({
  externalOrderId: marker,
  status: 'paid',
  currency: 'GBP',
  placedAt: '2026-11-20T09:00:00Z',
  updatedAt: '2026-11-20T09:05:00Z',
  paidAt: '2026-11-20T09:01:00Z',
  lines: [
    {
      externalLineId: 'L1',
      externalSku: marker,
      title: marker,
      quantity: 1,
      unitPriceGross: 1200,
    },
  ],
  shippingGross: 0,
  discountGross: 0,
  buyer: { name: `PIIMARK-${marker}`, email: 'piimark@example.test' },
  shippingAddress: {
    name: `PIIMARK-${marker}`,
    line1: '1 Example Street',
    city: 'Testville',
    postcode: 'TE1 1ST',
    country: 'GB',
  },
});

/** M19: an edit and a rule the walker aims at B. */
const adsEdit = (campaignId: string) => ({
  kind: 'campaign_state',
  campaign_id: campaignId,
  from_state: 'enabled',
  state: 'paused',
});
const adsRule = {
  name: 'Walker',
  applies_to: 'targets',
  campaign_ids: null,
  conditions: [{ metric: 'clicks', is: 'at_least', value: 10 }],
  lookback_days: 14,
  action: { kind: 'bid_down', percent_bp: 1000 },
  schedule: { kind: 'daily', time: '06:00' },
  max_change_bp: 2000,
  min_bid_pence: 5,
  max_bid_pence: 200,
};

describe('cross-workspace isolation on every route (TEN-1, AT-1, SEC-3)', () => {
  let cluster: RoleCluster;
  let main: MainDbHandle;
  let platformPool: pg.Pool;
  let tenancy: Tenancy;
  let store: EncryptedLocalFileStore;
  const linkKey = randomBytes(32);
  const A = randomUUID();
  const B = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const childA = randomUUID();
  const admin = randomUUID();
  const b = {
    company: '',
    job: '',
    file: '',
    invite: '',
    review: '',
    account: '',
    /** A conversation of that eBay account (T-1502). */
    conversation: '',
    /** A feedback of that eBay account (T-1502). */
    feedback: '',
    /** B's website account, set up with a key A never has (M11). */
    website: '',
    /** B's Amazon account, authorised by its seller (M18). */
    amazon: '',
    /** A feedback of that Amazon account (T-1802). */
    amazonFeedback: '',
    /** B's Amazon Ads account, with one picked profile and its campaign (T-1901). */
    ads: '',
    adsProfile: '',
    adsCampaign: '',
    /** A conversation of that Amazon account, and a file in it (T-1803). */
    amazonConversation: '',
    amazonFile: '',
    erasure: '',
    notification: '',
    /** T-1401: a reminder and a shared note of B's admin. */
    reminder: '',
    note: '',
    /** T-2001: a cluster with that Amazon account. */
    cluster: '',
  };
  const a = { company: '', job: '', sku: randomUUID() };
  // M08: B's Master SKU and listing, seeded in beforeAll (T-0801).
  const catalogueB: { sku: string; listing: string } = { sku: randomUUID(), listing: randomUUID() };
  /** M16 (T-1601): B's finance rows, seeded in beforeAll. */
  const financeB: Record<
    'supplier' | 'category' | 'expense' | 'attachment' | 'recurring' | 'employee' | 'payroll',
    string
  > = {
    supplier: randomUUID(),
    category: randomUUID(),
    expense: randomUUID(),
    attachment: randomUUID(),
    recurring: randomUUID(),
    employee: randomUUID(),
    payroll: randomUUID(),
  };
  /** T-1701: B's fee type, payout and transfer, seeded in beforeAll. */
  const moneyB = { feeType: '', payout: '', transfer: '', second: '' };
  // M10: B's two orders of one buyer, in one same-buyer group (T-1002).
  const ordersB = { first: '', second: '', group: '', refund: '' };
  const TODAY = '2026-11-21';

  /** A stock write in the walk would be a write to B: the queue refuses it. */
  const stockEngine = () =>
    new StockEngine(main.db, {
      pushes: { enqueue: () => Promise.reject(new Error('a stock write in the isolation walk')) },
      notifier: new Notifier({ store: new NotificationRepository(main.db) }),
    });
  const repos = () => ({
    workspaces: new WorkspaceRepository(main.db),
    companies: new CompanyRepository(main.db),
    jobs: new JobRecordRepository(main.db),
    users: new UserRepository(main.db),
    memberships: new MembershipRepository(main.db),
  });

  const financeKeys = new WorkspaceDataKeys(parseKeyring('secrets', generateKekLine(1)));
  const finance = () => new FinanceRepository(main.db, { dataKeys: financeKeys });
  const channelMoney = () => new ChannelFinanceRepository(main.db);
  const figures = () => new FinanceFigureRepository(main.db);
  const profit = () => new ProfitRepository(main.db);
  const adsEnqueue = () => Promise.reject(new Error('an Ads edit in the isolation walk'));
  const transfers = () =>
    new TransferRepository(main.db, { render: () => Promise.resolve(Buffer.from('%PDF-1.7')) });

  /** Everything workspace B holds, read inside B's own tenant transaction. */
  const snapshotB = async () => {
    // T-1401: only the users they are for can read them.
    const tools = await tenancy.runWorkspace({ workspaceId: B, userId: userB }, async (ctx) => ({
      reminders: await new ReminderRepository(main.db).list(ctx, 'open', { offset: 0, limit: 100 }),
      note: await new NoteRepository(main.db).get(ctx, b.note),
    }));
    expect([tools.reminders.total, tools.note?.id]).toEqual([1, b.note]);
    return tenancy.runWorkspace({ workspaceId: B }, async (ctx: TenantContext) => {
      const r = repos();
      return JSON.stringify(
        {
          tools,
          workspace: await r.workspaces.get(ctx),
          companies: await r.companies.list(ctx),
          job: await r.jobs.get(ctx, b.job),
          file: await new FileRepository(main.db).get(ctx, b.file),
          accounts: await new ChannelAccountRepository(main.db).list(ctx),
          amazon: await new AmazonAccountRepository(main.db).get(ctx, b.amazon, new Date()),
          // T-1901: its Ads account, profiles, campaign, figures and settings.
          ads: await new AdsAccountRepository(main.db).get(ctx, b.ads, new Date()),
          adsCampaign: await new AdsFigureRepository(main.db).campaign(ctx, b.adsCampaign),
          adsSettings: await new AdsFigureRepository(main.db).settings(ctx),
          // T-1802: its health reading, feedback and thresholds.
          amazonHealth: await new AmazonHealthRepository(main.db).cards(ctx, {}, TODAY),
          amazonThresholds: await new AmazonHealthRepository(main.db).thresholds(ctx),
          amazonFeedback: await new AmazonHealthRepository(main.db).listFeedback(
            ctx,
            { channelAccountId: b.amazon },
            { offset: 0, limit: 100 },
            1000,
          ),
          reviewRequests: await new AmazonReviewRepository(main.db).accounts(ctx, {}, new Date(0)),
          // T-1803: its Amazon conversation, and its message address with the token in it.
          amazonThread: await new AmazonInboxRepository(main.db).thread(
            ctx,
            b.amazonConversation,
            200,
          ),
          amazonMessaging: await new AmazonInboxRepository(main.db).messaging(ctx, b.amazon),
          // T-1502: its eBay conversation and saved replies.
          ebayThread: await new EbayInboxRepository(main.db).thread(ctx, b.conversation, 200),
          replyTemplates: await new EbayInboxRepository(main.db).templates(ctx),
          // T-1502: its eBay feedback, counts and seller standards.
          ebayFeedback: await new EbayFeedbackRepository(main.db).get(ctx, b.feedback),
          ebayFeedbackCounts: await new EbayFeedbackRepository(main.db).counts(ctx, {}),
          ebayStandards: await new EbayStandardsRepository(main.db).cards(ctx, {}),
          users: await r.users.list(ctx),
          audit: await new AuditLog(main.db).list(ctx, {}, { limit: 200 }),
          members: await new MemberAccessRepository(main.db).list(ctx),
          invites: await new InviteRepository(main.db).pending(ctx),
          reviews: await new AccessReviewRepository(main.db).list(ctx),
          erasures: await new ErasureRequestRepository(main.db).list(ctx),
          notifications: await new NotificationRepository(main.db).list(
            ctx,
            { userId: userB, tabs: 'all' },
            {},
            { limit: 200 },
          ),
          // M08: the catalogue is workspace-shared, so all of it is B's.
          skus: await new CatalogueRepository(main.db).listSkus(
            ctx,
            { offset: 0, limit: 100 },
            TODAY,
            1000,
          ),
          sku: await new CatalogueRepository(main.db).getSku(ctx, catalogueB.sku, TODAY),
          listings: await new CatalogueRepository(main.db).listListings(
            ctx,
            { offset: 0, limit: 100 },
            1000,
          ),
          vatRates: await new CatalogueRepository(main.db).vatRates(ctx),
          // M09: B's stock, change log and buffers.
          stock: await stockEngine().listStock(ctx, { offset: 0, limit: 100 }, 1000),
          stockDetail: await stockEngine().getStock(ctx, catalogueB.sku),
          movements: await stockEngine().listMovements(ctx, { offset: 0, limit: 100 }, 1000),
          buffers: await stockEngine().buffers(ctx),
          // M10: B's orders (notes, status), returns and group, and its hours for groups.
          graceHours: await new WorkspaceRepository(main.db).groupGraceHours(ctx),
          // T-0205: its first-run wizard, with what was skipped.
          setup: await new WorkspaceRepository(main.db).setup(ctx, new Date()),
          orders: await new OrderReads(main.db).list(ctx, {}, { offset: 0, limit: 100 }, 1000),
          order: await new OrderReads(main.db).detail(ctx, ordersB.first),
          group: await new OrderReads(main.db).group(ctx, ordersB.group),
          // M12: B's carriers, costs, settings, label, batch and reconcile list.
          carriers: await new ShippingRepository(main.db).carrierAccounts(ctx),
          costs: await new ShippingRepository(main.db).costs(ctx, shipB.carrier),
          shippingSettings: await new ShippingRepository(main.db).settings(ctx),
          shipment: await new ShippingRepository(main.db).shipment(ctx, shipB.shipment),
          batch: await new ShippingRepository(main.db).batch(ctx, shipB.batch),
          reconcile: await new ShippingRepository(main.db).reconcile(ctx, {
            limit: 100,
            offset: 0,
          }),
          // M16: B's costs, with their files and history, and its suppliers' bank details.
          categories: await finance().listCategories(ctx),
          suppliers: await finance().listSuppliers(ctx, {}, { offset: 0, limit: 100 }, 1000),
          bank: await finance().bankDetails(ctx, financeB.supplier),
          expenses: await finance().listExpenses(ctx, {}, { offset: 0, limit: 100 }),
          expense: await finance().getExpense(ctx, financeB.expense),
          // T-1701: B's fees, their VAT treatment, invoice totals, payouts and transfers.
          fees: await channelMoney().listFees(ctx, {}, { offset: 0, limit: 100 }),
          feeTypes: await channelMoney().listFeeTypes(ctx, {}),
          invoiceVat: await channelMoney().listInvoiceVat(ctx, {}, { offset: 0, limit: 100 }),
          payouts: await channelMoney().listPayouts(ctx, {}, { offset: 0, limit: 100 }),
          transfer: await transfers().get(ctx, moneyB.transfer),
          // T-2001: B's clusters.
          clusters: await profit().clusters(ctx),
          // T-1702: B's VAT cycle, filings, settlement, P&L, account codes and settings.
          vatPeriods: await figures().periods(ctx, b.company),
          settlement: await figures().settlement(ctx, b.company, {
            from: '2026-07-01',
            to: '2026-09-30',
          }),
          pnl: await figures().profitAndLoss(ctx, { from: '2026-12-01', to: '2026-12-31' }),
          xero: await figures().xeroAccounts(ctx, b.company),
          financeSettings: await figures().settings(ctx),
          recurring: await new RecurringRepository(main.db).list(
            ctx,
            {},
            { offset: 0, limit: 100 },
          ),
          employees: await new PayrollRepository(main.db).listEmployees(
            ctx,
            {},
            { offset: 0, limit: 100 },
          ),
          payroll: await new PayrollRepository(main.db).listPayroll(
            ctx,
            {},
            { offset: 0, limit: 100 },
          ),
        },
        // Pence are bigint; the snapshot only needs them as text.
        (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      );
    });
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', [
      'ob_owner',
      'ob_app',
      'ob_platform',
    ]);
    await migrateMain(cluster.connection('ob_owner'));
    main = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    platformPool = new pg.Pool({ ...cluster.connection('ob_platform'), max: 1 });
    tenancy = new Tenancy(main.db);
    const r = repos();
    const root = mkdtempSync(join(tmpdir(), 'ob-isolation-'));
    store = new EncryptedLocalFileStore({
      root,
      keys: new FileKeyStore(root, parseKeyring('secrets', generateKekLine(1))),
      metadata: new FileRepository(main.db),
      linkKey,
    });

    for (const [ws, name, user] of [
      [A, 'Workspace A', userA],
      [B, `${MARKER} workspace`, userB],
    ] as const) {
      await tenancy.run({ workspaceId: ws, companyIds: [], userId: user }, async (ctx) => {
        await r.workspaces.create(ctx, { name });
        await r.users.create(ctx, {
          id: user,
          email: `${user}@example.test`,
          // Only B's rows carry the marker, so anything of A may show up freely.
          name: ws === B ? `${MARKER}-${user}` : 'User of A',
        });
        await r.memberships.add(ctx, { userId: user, role: 'admin' });
      });
    }
    // A child of A with nothing ticked (PERM-6): the second walk runs as them.
    await tenancy.run({ workspaceId: A, companyIds: [], userId: childA }, async (ctx) => {
      await r.users.create(ctx, { id: childA, email: `${childA}@example.test`, name: 'Child A' });
      await r.memberships.add(ctx, { userId: childA, role: 'member' });
    });
    await tenancy.runWorkspace({ workspaceId: B, userId: userB }, async (ctx) => {
      b.invite = (
        await new InviteRepository(main.db).create(
          ctx,
          {
            email: `${MARKER.toLowerCase()}@example.test`,
            role: 'member',
            tabs: [],
            companyIds: [],
          },
          new Date(),
        )
      ).id;
      b.review = (await new AccessReviewRepository(main.db).ensureDue(ctx, new Date()))?.id ?? '';
      b.erasure = (
        await new ErasureRequestRepository(main.db).create(ctx, {
          id: randomUUID(),
          requestedBy: userB,
          piiRefs: [randomUUID()],
          at: new Date(),
        })
      ).id;
    });
    // T-0501: a notification of B, on a record of B's company.
    b.notification = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const id = randomUUID();
      await new NotificationRepository(main.db).raise(
        ctx,
        checkRaise({ type: 'reminders.due', record: { kind: 'reminder', id } }, 'workspace'),
        new Date(),
      );
      return (
        (
          await new NotificationRepository(main.db).list(
            ctx,
            { userId: userB, tabs: 'all' },
            {},
            { limit: 1 },
          )
        ).items[0]?.id ?? ''
      );
    });
    await tenancy.runWorkspace({ workspaceId: B, userId: userB }, async (ctx) => {
      const reminder = await new ReminderRepository(main.db).create(ctx, {
        title: `${MARKER} reminder`,
        details: MARKER,
        day: '2099-01-01',
        time: '09:00',
        recurrence: 'daily',
        assigneeId: userB,
      });
      const note = await new NoteRepository(main.db).create(
        ctx,
        { actor: { kind: 'user', userId: userB } },
        { title: `${MARKER} note`, body: MARKER, shared: true },
      );
      b.reminder = reminder.id;
      b.note = note.id;
    });
    a.company = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      r.companies.create(ctx, { legalName: 'A Ltd', tradingName: 'A', registeredAddress: address }),
    );
    b.company = await tenancy.runWorkspace({ workspaceId: B }, (ctx) =>
      r.companies.create(ctx, {
        legalName: `${MARKER} Ltd`,
        tradingName: MARKER,
        registeredAddress: address,
      }),
    );
    b.account = await tenancy.runWorkspace({ workspaceId: B }, (ctx) =>
      new ChannelAccountRepository(main.db).create(ctx, {
        companyId: b.company,
        provider: 'ebay',
        displayName: `${MARKER} ebay`,
      }),
    );
    // T-1502: a conversation with one message, and a saved reply. The text itself is the vault's.
    b.conversation = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const inbox = new EbayInboxRepository(main.db);
      await inbox.putTemplates(ctx, [{ id: randomUUID(), name: MARKER, text: `${MARKER} text` }]);
      const { id } = await inbox.store(
        ctx,
        { channelAccountId: b.account, companyId: b.company },
        {
          externalId: `${MARKER}-conversation`,
          itemId: `${MARKER}-item`,
          unread: 1,
          archived: false,
          lastMessageAt: new Date(),
          lastMessageFrom: 'buyer',
          olderOnEbay: false,
        },
        [
          {
            externalId: `${MARKER}-message`,
            sender: 'buyer',
            writtenAt: new Date(),
            attachments: 0,
            piiRef: randomUUID(),
          },
        ],
        new Date(),
      );
      return id;
    });
    // T-1502: one feedback of that account, its counts and its seller standards.
    b.feedback = randomUUID();
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const account = { channelAccountId: b.account, companyId: b.company };
      const at = new Date();
      const none = { positive: 0, neutral: 0, negative: 1 };
      const feedback = new EbayFeedbackRepository(main.db);
      await feedback.store(
        ctx,
        account,
        [
          {
            id: b.feedback,
            externalId: `${MARKER}-feedback`.slice(-40),
            rating: 'negative',
            comment: `${MARKER} comment`,
            leftAt: at,
            itemId: null,
            itemTitle: `${MARKER} item`,
            piiRef: randomUUID(),
            reply: null,
          },
        ],
        at,
      );
      await feedback.finish(ctx, account, {
        at,
        full: true,
        counts: { '30': none, '180': none, '365': none },
        oldest: new Date(0),
        missingSince: null,
      });
      const figure = { value: 1, count: 1, of: 100, level: null, from: null, to: null };
      const reading = {
        level: 'below_standard' as const,
        evaluatedAt: at,
        month: '2027-01',
        metrics: {
          transaction_defect_rate: figure,
          cases_without_resolution: figure,
          late_delivery_rate: figure,
        },
      };
      await new EbayStandardsRepository(main.db).store(
        ctx,
        account,
        { current: reading, projected: reading },
        { day: TODAY, now: at, parserVersion: 1 },
      );
    });
    b.website = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const id = await new ChannelAccountRepository(main.db).create(ctx, {
        companyId: b.company,
        provider: 'website',
        displayName: `${MARKER} website`,
      });
      await new WebsiteConnectionRepository(main.db).create(ctx, {
        channelAccountId: id,
        companyId: b.company,
        baseUrl: 'https://website-b.example.test',
        keyHash: createHash('sha256').update(`obw_${MARKER}-b-key`).digest(),
        keyHint: 'bkey',
      });
      return id;
    });
    // M18: an Amazon account of B its seller has authorised, so A's calls reach the real handlers.
    b.amazon = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const id = await new ChannelAccountRepository(main.db).create(ctx, {
        companyId: b.company,
        provider: 'amazon',
        displayName: `${MARKER} amazon`,
      });
      const at = new Date();
      const amazon = new AmazonAccountRepository(main.db);
      const account = { channelAccountId: id, companyId: b.company, sellingPartnerId: SELLER_B };
      await amazon.authorise(ctx, account, at);
      await amazon.confirm(ctx, id, at, at);
      const health = new AmazonHealthRepository(main.db);
      const metric = { value: 1, from: TODAY, to: TODAY };
      await health.storeHealth(
        ctx,
        account,
        {
          status: 'normal',
          rating: 'good',
          metrics: {
            order_defect_rate: metric,
            late_shipment_rate: metric,
            cancel_rate: metric,
            valid_tracking_rate: metric,
            policy_violations: metric,
          },
        },
        { day: TODAY, now: at, parserVersion: 1 },
      );
      const { rated } = await health.storeFeedback(
        ctx,
        account,
        [{ leftOn: TODAY, stars: 1, comment: MARKER, orderId: `${MARKER}-A1` }],
        { day: TODAY, now: at },
      );
      b.amazonFeedback = rated[0]?.id ?? '';
      await new AmazonReviewRepository(main.db).put(
        ctx,
        account,
        { enabled: false, excludedSkus: [`${MARKER}-SKU`] },
        at,
      );
      return id;
    });
    // M19: an Amazon Ads account of B, with a picked profile and figures of its own.
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const at = new Date();
      b.ads = await new ChannelAccountRepository(main.db).create(ctx, {
        companyId: b.company,
        provider: 'amazon_ads',
        displayName: `${MARKER} adverts`,
      });
      const ads = new AdsAccountRepository(main.db);
      const account = { channelAccountId: b.ads, companyId: b.company };
      await ads.authorise(ctx, account, at);
      await ads.storeProfiles(
        ctx,
        account,
        [
          {
            profileId: '87654321',
            name: `${MARKER} profile`,
            sellerId: null,
            advertiserAccountId: null,
            canEdit: true,
          },
        ],
        at,
      );
      const { added } = await ads.setProfiles(
        ctx,
        { actor: { kind: 'system' } },
        {
          channelAccountId: b.ads,
          profiles: [{ amazonProfileId: '87654321', amazonAccountId: b.amazon }],
          deleteRemoved: false,
        },
        at,
      );
      b.adsProfile = added[0] ?? '';
      await new AdsWarehouse(main.db).storeStructure(
        ctx,
        b.adsProfile,
        {
          campaigns: [
            {
              id: '4001',
              name: `${MARKER} campaign`,
              adProduct: 'sponsored_products',
              targeting: 'manual',
              state: 'enabled',
              budget: { period: 'daily', pence: 1_000 },
              startDate: null,
              endDate: null,
              bidStrategy: null,
            },
          ],
          adGroups: [],
          targets: [],
        },
        at,
      );
      const figures = new AdsFigureRepository(main.db);
      const range = { from: TODAY, to: TODAY };
      const { items } = await figures.campaigns(ctx, {
        range,
        before: range,
        sort: 'spend',
        order: 'desc',
        page: { offset: 0, limit: 10 },
      });
      b.adsCampaign = items[0]?.id ?? '';
    });
    b.cluster = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const by = { actor: { kind: 'user' as const, userId: userB } };
      const input = { name: `${MARKER} cluster`, accountIds: [b.amazon] };
      return (await profit().createCluster(ctx, by, input)).id;
    });
    // T-1803: its message address, and a conversation with one message and one file.
    b.amazonConversation = randomUUID();
    b.amazonFile = randomUUID();
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const inbox = new AmazonInboxRepository(main.db);
      const account = { channelAccountId: b.amazon, companyId: b.company };
      const at = new Date();
      await inbox.start(ctx, account, AMAZON_TOKEN_B, at);
      await inbox.store(
        ctx,
        account,
        {
          conversationId: b.amazonConversation,
          externalId: randomUUID().replaceAll('-', '').repeat(2),
          writtenAt: at,
          orderId: null,
          piiRef: randomUUID(),
          files: [{ id: b.amazonFile, contentType: 'image/png', sizeBytes: 9, state: 'clean' }],
          filesLeftOut: 0,
        },
        at,
      );
    });
    // M08: B's Master SKU with a COGS, and a listing of B's account mapped to it.
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const catalogue = new CatalogueRepository(main.db);
      await catalogue.createSku(
        ctx,
        {
          id: catalogueB.sku,
          sku: `${MARKER}-SKU`,
          title: `${MARKER} product`,
          shortDescription: MARKER,
          weightG: 100,
          manufacturer: `${MARKER} maker`,
          vatType: 'standard',
          firstCogs: { cogsPence: pence(123n), effectiveFrom: '2026-01-01' },
        },
        null,
        new Date(),
      );
      await catalogue.upsertDiscovered(
        ctx,
        b.account,
        'ebay',
        [
          {
            externalSku: `${MARKER}-SKU`,
            externalId: `${MARKER}-item`,
            title: MARKER,
            fulfilment: null,
            inventoryApi: true,
            quantity: 3,
          },
        ],
        new Date(),
      );
      const found = await catalogue.listListings(ctx, { offset: 0, limit: 1 }, 10);
      catalogueB.listing = found.items[0]?.id ?? catalogueB.listing;
    });
    // M10: two orders of one buyer on B's account, grouped (the vault's match is stood in for).
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const ingest = new OrderIngest(main.db, {
        catalogue: new CatalogueRepository(main.db),
        ports: {
          cancelPii: () => Promise.resolve(),
          shortenPii: () => Promise.resolve(),
          totalMismatch: () => Promise.resolve(),
          lateMapped: () => Promise.resolve(),
          regroup: () => Promise.resolve(),
        },
      });
      const order = (ref: string, at: string) => ({
        externalId: ref,
        rawStatus: 'NOT_STARTED/PAID',
        state: 'awaiting_dispatch' as const,
        updatedAt: new Date(at),
        placedAt: new Date(at),
        paidAt: new Date(at),
        shipBy: null,
        dispatchedAt: null,
        deliveredAt: null,
        cancelledAt: null,
        discount: pence(0n),
        shipping: pence(0n),
        channelTotal: null,
        shipToCountry: 'GB',
        fba: false,
        cancelRequested: false,
        lines: [
          {
            lineId: 'L1',
            sku: `${MARKER}-SKU`,
            quantity: 1,
            title: MARKER,
            linePrice: pence(1000n),
          },
        ],
        refunds: [
          { refundId: `${MARKER}-R`, refundedAt: new Date(at), amount: pence(100n), lines: null },
        ],
        pii: { kind: 'stored' as const, piiRef: randomUUID() },
      });
      await ingest.apply(ctx, b.account, [
        order(`${MARKER}-ORD-1`, '2026-11-21T10:00:00Z'),
        order(`${MARKER}-ORD-2`, '2026-11-21T11:00:00Z'),
      ]);
      const reads = new OrderReads(main.db);
      const listed = await reads.list(ctx, {}, { offset: 0, limit: 10 }, 10);
      const subjects = listed.items.map((r) => `${b.account}:${r.orderRef}`);
      await reads.applyGroups(ctx, b.account, new Map(subjects.map((s) => [s, 'one-buyer'])));
      const grouped = await reads.list(ctx, {}, { offset: 0, limit: 10 }, 10);
      ordersB.first = grouped.items[0]?.id ?? '';
      ordersB.second = grouped.items[1]?.id ?? '';
      ordersB.refund = (await reads.detail(ctx, ordersB.first))?.refunds[0]?.id ?? '';
      ordersB.group = grouped.items[0]?.group?.id ?? '';
    });
    // M12 (T-1201): B's Evri account, a label cost and a bought label for its first order, with
    // its batch and parcel; the walk may neither read nor change any of them.
    await tenancy.runWorkspace({ workspaceId: B }, async (raw) => {
      const ctx = { ...raw, companyIds: [b.company] };
      shipB.carrier = await new ChannelAccountRepository(main.db).create(ctx, {
        companyId: b.company,
        provider: 'evri',
        displayName: `${MARKER} Evri`,
      });
      const shipping = new ShippingRepository(main.db);
      await shipping.putCosts(ctx, shipB.carrier, [
        { serviceCode: 'standard', costPence: 777n, vatRateBp: 2000 },
      ]);
      const { batchId } = await shipping.requestLabels(
        ctx,
        {
          userId: null,
          orders: [
            {
              orderId: ordersB.first,
              carrierAccountId: shipB.carrier,
              serviceCode: 'standard',
              parcels: [{ weightG: 500 }],
            },
          ],
        },
        { validService: () => true, queue: () => Promise.resolve() },
      );
      shipB.batch = batchId;
      shipB.shipment = (await shipping.batch(ctx, batchId))?.[0]?.shipmentId ?? '';
      shipB.parcel = (await shipping.work(ctx, shipB.shipment))?.parcels[0]?.id ?? '';
      await shipping.parcelSending(ctx, shipB.parcel);
      await shipping.parcelAnswered(ctx, shipB.parcel, {
        state: 'created',
        barcode: `${MARKER}-BC`,
      });
      await shipping.settle(ctx, shipB.shipment);
      await shipping.labelStored(ctx, shipB.shipment);
    });
    await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new CatalogueRepository(main.db).createSku(
        ctx,
        {
          id: a.sku,
          sku: 'A-OWN-1',
          title: 'Own product',
          shortDescription: 'Own',
          weightG: 1,
          vatType: 'reduced',
        },
        null,
        new Date(),
      ),
    );
    const job = (ws: string) =>
      tenancy.runWorkspace(
        { workspaceId: ws },
        async (ctx) =>
          (
            await r.jobs.createAndEnqueue(
              ctx,
              {
                id: randomUUID(),
                type: 'orders.export',
                idempotencyKey: ws === B ? `${MARKER}-export` : 'export-a',
              },
              () => Promise.resolve(),
            )
          ).id,
      );
    a.job = await job(A);
    b.job = await job(B);
    // An audit event in B that names B's own rows (AUD-4 routes are walked too).
    await tenancy.runWorkspace({ workspaceId: B, userId: userB }, (ctx) =>
      new AuditLog(main.db).record(ctx, {
        action: 'connection.added',
        actor: { kind: 'user', userId: userB },
        entityId: b.company,
        after: { provider: 'ebay', display_name: `${MARKER} ebay`, company_id: b.company },
        reason: `${MARKER} reason`,
      }),
    );
    // T-0504: the console's own checks read the admin flag and MFA from the database.
    const su = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await su.connect();
    try {
      // M11: the website module on in both workspaces, so the walk reaches the website handlers.
      for (const ws of [A, B]) {
        await su.query(`SELECT app.workspace_set_module($1, 'website_connector', true)`, [ws]);
        await su.query(`SELECT app.workspace_set_module($1, 'advertising', true)`, [ws]);
      }
      await su.query(
        `INSERT INTO app.users (id, email, name, platform_admin)
         VALUES ($1, $2, 'Platform admin', true)`,
        [admin, `${admin}@example.test`],
      );
      await su.query(
        `INSERT INTO app.user_auth (user_id, password_hash, password_set_at, totp_secret,
                                    totp_key_version, mfa_confirmed_at)
         VALUES ($1, '$argon2id$synthetic', now(), '\\x00', 1, now())`,
        [admin],
      );
      // PLAT-2: a usage row of B's account (M07 writes these): the console shows its ids only.
      await su.query(
        `INSERT INTO app.api_usage_daily (workspace_id, channel_account_id, provider, api, day,
                                          calls, cap, updated_at)
         VALUES ($1, $2, 'ebay', 'sell.fulfillment', current_date, 12, 5000, now())`,
        [B, b.account],
      );
    } finally {
      await su.end();
    }
    // SHP-6: packing slips on in A, so the walk's slip request for B's order meets the tenancy
    // check, not the setting (F-M12-end-03 made the setting answer 404 first).
    await tenancy.runWorkspace({ workspaceId: A }, async (ctx) => {
      const repo = new ShippingRepository(main.db);
      await repo.putSettings(ctx, { ...(await repo.settings(ctx)), packingSlipEnabled: true });
    });
    b.file = await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const id = await store.put(ctx, {
        body: PDF,
        contentType: 'application/pdf',
        sizeBytes: PDF.length,
      });
      await store.setState(ctx, id, 'clean');
      return id;
    });
    // M16: B's supplier with bank details, and an expense with an attached file.
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const by = { actor: { kind: 'system' as const } };
      const made = await finance().createExpense(ctx, by, {
        supplier: { name: `${MARKER} supplier` },
        category: { name: `${MARKER} category` },
        companyId: b.company,
        reason: 'Seeded for the walker',
        invoiceDate: '2026-11-01',
        dueDate: '2026-11-30',
        money: { basis: 'inclusive', amount: pence(1_200n), rateBp: 2_000 },
        invoiceNumber: `${MARKER}-INV`,
        notes: MARKER,
        status: 'unpaid',
      });
      financeB.expense = made.id;
      financeB.supplier = made.supplier.id;
      financeB.category = made.category.id;
      await finance().setBankDetails(ctx, by, made.supplier.id, {
        accountName: `${MARKER} account`,
        sortCode: '102030',
        accountNumber: '87654321',
        iban: null,
      });
      const added = await finance().addAttachment(ctx, by, made.id, {
        fileId: b.file,
        filename: `${MARKER}.pdf`,
      });
      financeB.attachment = added.id;
      const template = await new RecurringRepository(main.db).create(ctx, by, {
        companyId: b.company,
        reason: 'Seeded for the walker',
        supplier: { id: financeB.supplier },
        category: { id: financeB.category },
        money: { basis: 'inclusive', amount: pence(1_200n), rateBp: 2_000 },
        notes: MARKER,
        frequency: 'monthly',
        startDate: '2026-11-01',
        autoPaid: false,
      });
      financeB.recurring = template.id;
      const payroll = new PayrollRepository(main.db);
      const employee = await payroll.createEmployee(ctx, by, {
        companyId: b.company,
        name: `${MARKER} employee`,
        reference: 'B-001',
        role: MARKER,
        workMode: 'onsite',
        startDate: '2026-01-05',
        active: true,
      });
      financeB.employee = employee.id;
      const record = await payroll.createPayroll(ctx, by, {
        employeeId: employee.id,
        month: '2026-11',
        paymentDate: '2026-11-30',
        totalCost: 250_000n,
        netPaid: 190_000n,
        providerReference: MARKER,
      });
      financeB.payroll = record.id;
    });
    // T-1701: B's fee, payout, invoice total and a transfer between its two companies.
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      moneyB.second = await new CompanyRepository(main.db).create(ctx, {
        legalName: `${MARKER} second Ltd`,
        tradingName: `${MARKER} second`,
        registeredAddress: { line1: '2 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
      });
    });
    await tenancy.runWorkspace({ workspaceId: B }, async (ctx) => {
      const by = { actor: { kind: 'system' as const } };
      const account = {
        channelAccountId: b.amazon,
        companyId: b.company,
        provider: 'amazon' as const,
      };
      const at = new Date('2026-12-01T10:00:00Z');
      await channelMoney().storeEntries(
        ctx,
        account,
        wholeTransactions([
          {
            transactionRef: `${MARKER}-T1`,
            line: 'fee:Commission',
            kind: 'fee' as const,
            code: 'Commission',
            amount: -300,
            vat: null,
            orderRef: null,
            payoutRef: `${MARKER}-P1`,
            postedAt: at,
          },
        ]),
        at,
      );
      const payout = { payoutRef: `${MARKER}-P1`, state: 'paid' as const, net: -300, opening: 0 };
      await channelMoney().storePayouts(
        ctx,
        account,
        [{ ...payout, periodFrom: at, periodTo: at, paidAt: at }],
        at,
      );
      await channelMoney().setInvoiceVat(ctx, by, {
        channelAccountId: b.amazon,
        month: '2026-12',
        vat: 77n,
      });
      const page = { offset: 0, limit: 1 };
      moneyB.feeType = (await channelMoney().listFeeTypes(ctx, {})).items[0]?.id ?? '';
      moneyB.payout = (await channelMoney().listPayouts(ctx, {}, page)).items[0]?.id ?? '';
      const made = await transfers().create(ctx, by, {
        clientRef: randomUUID(),
        fromCompanyId: b.company,
        toCompanyId: moneyB.second,
        type: 'other',
        date: '2026-12-01',
        description: MARKER,
        lines: [{ description: MARKER, net: 100n, vat: 'standard' }],
      });
      moneyB.transfer = made.id;
    });
  });

  afterAll(async () => {
    await platformPool.end();
    await main.destroy();
    await cluster.container.stop();
  });

  const app = () => {
    const r = repos();
    return buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      directory: { workspaces: r.workspaces, companies: r.companies },
      audit: new AuditLog(main.db),
      deletion: { log: new DeletionLog(main.db), accounts: new ChannelAccountRepository(main.db) },
      jobs: r.jobs,
      files: { store, linkKey },
      finance: {
        repo: finance(),
        recurring: new RecurringRepository(main.db),
        payroll: new PayrollRepository(main.db),
        importer: new ExpenseImporter(main.db),
        files: store,
        queue: {
          send: () => Promise.resolve(undefined),
        } as unknown as Pick<JobQueue, 'send'>,
        notifier: new Notifier({ store: new NotificationRepository(main.db) }),
      },
      financeSources: {
        channels: channelMoney(),
        transfers: transfers(),
        ebayReady: () => Promise.resolve(true),
      },
      financeFigures: {
        figures: figures(),
        channels: channelMoney(),
        transfers: transfers(),
        finance: finance(),
        payroll: new PayrollRepository(main.db),
        companies: new CompanyRepository(main.db),
        accounts: new ChannelAccountRepository(main.db),
        files: { get: () => Promise.reject(new Error('no file here')) },
        audit: new AuditLog(main.db),
      },
      profit: { repo: profit(), audit: new AuditLog(main.db) },
      forecast: { repo: new ForecastRepository(main.db), audit: new AuditLog(main.db) },
      home: {
        orders: new OrderReads(main.db),
        shipping: new ShippingRepository(main.db),
        profit: profit(),
        accounts: new ChannelAccountRepository(main.db),
        connections: new ConnectionRepository(main.db, { environment: 'mock' }),
        amazonHealth: new AmazonHealthRepository(main.db),
        ebayStandards: new EbayStandardsRepository(main.db),
        forecast: new ForecastRepository(main.db),
        stock: stockEngine(),
        reminders: new ReminderRepository(main.db),
        reviews: new AccessReviewRepository(main.db),
      },
      tools: { reminders: new ReminderRepository(main.db), notes: new NoteRepository(main.db) },
      ...stubAuth(),
      people: {
        members: new MemberAccessRepository(main.db),
        invites: new InviteRepository(main.db),
        reviews: new AccessReviewRepository(main.db),
        console: new PlatformConsole(main.db),
        workspaces: r.workspaces,
        store: new AuthStore(main.db),
        notifier: { invite: () => Promise.resolve() },
        audit: new AuditLog(main.db),
        notices: { resolve: () => Promise.reject(new Error('a notice in the isolation walk')) },
        tenancy,
      },
      // T-0404: a stand-in vault that echoes the workspace it was asked about, so a request that
      // reached B's PII would show B's id in its answer.
      privacy: {
        vault: {
          search: (req) =>
            Promise.resolve({
              matches: [
                {
                  pii_ref: randomUUID(),
                  kind: 'buyer_contact' as const,
                  subject_type: 'order',
                  subject_id: req.workspaceId,
                  channel_account_id: null,
                },
              ],
              truncated: false,
            }),
          mask: () => Promise.resolve({ records: [] }),
          readFull: (req) =>
            Promise.resolve({
              pii_ref: req.piiRef,
              kind: 'buyer_contact' as const,
              subject_type: 'order',
              subject_id: req.workspaceId,
              fields: {},
            }),
        },
        erasures: new ErasureRequestRepository(main.db),
        queue: { send: () => Promise.resolve({ id: randomUUID(), created: true }) },
        audit: new AuditLog(main.db),
      },
      notifications: { notifications: new NotificationRepository(main.db) },
      // T-0701: Connections and the OAuth return, with a stand-in for the provider exchange.
      connections: {
        connections: new ConnectionRepository(main.db, { environment: 'mock' }),
        oauth: {
          flows: {
            consent: () => Promise.resolve('http://provider-mocks:8080/ebay/oauth2/authorize'),
            exchange: () => Promise.reject(new Error('no provider in this test')),
          },
          states: new OAuthStateRepository(main.db),
          credentials: new AccountCredentials(
            main.db,
            new CredentialRepository({
              keyring: parseKeyring('secrets', generateKekLine(1)),
              logger,
            }),
          ),
          tenancy,
          audit: new AuditLog(main.db),
          notifier: new Notifier({ store: new NotificationRepository(main.db) }),
          appOrigin: 'https://app.omnibridge.test',
          ebay: {
            shops: { reopen: () => Promise.resolve(true) },
            firstCall: () => Promise.resolve(),
          },
        },
        // T-0702: a registered bulk action, so the walk reaches the account-scope check (SAFE-1).
        bulk: {
          confirmations: new BulkConfirmationRepository(main.db),
          actions: {
            stock_push: {
              tab: 'stock-catalogue',
              params: z.object({}).strict(),
              run: () => Promise.reject(new Error('a bulk write ran in the isolation walk')),
            },
          },
        },
        // M18: the real Amazon handlers (invariant 4); a first call in the walk would act for B.
        amazon: {
          accounts: new AmazonAccountRepository(main.db),
          channelAccounts: new ChannelAccountRepository(main.db),
          firstCall: () => Promise.reject(new Error('an Amazon first call in the isolation walk')),
        },
        // T-1901: the real Amazon Ads handlers; a read queued in the walk would be B's.
        ads: {
          accounts: new AdsAccountRepository(main.db),
          channelAccounts: new ChannelAccountRepository(main.db),
          readProfiles: () => Promise.reject(new Error('an Ads read in the isolation walk')),
          readFigures: () => Promise.reject(new Error('an Ads read in the isolation walk')),
        },
        logger,
      },
      modules: r.workspaces,
      advertising: {
        figures: new AdsFigureRepository(main.db),
        changes: new AdsChangeRepository(main.db, { enqueue: adsEnqueue }),
        drafts: new AdsDraftRepository(main.db, {
          changes: new AdsChangeRepository(main.db),
          enqueue: adsEnqueue,
        }),
        imports: new AdsImportRepository(main.db),
        rules: new AdsRuleRepository(main.db, { changes: new AdsChangeRepository(main.db) }),
        tryRule: () => Promise.reject(new Error('a dry run in the isolation walk')),
      },
      // T-1802: the real health and feedback handlers.
      amazonHealth: {
        health: new AmazonHealthRepository(main.db),
        reviews: new AmazonReviewRepository(main.db),
        reads: new OrderReads(main.db),
        audit: new AuditLog(main.db),
        feedbackCleared: () => Promise.reject(new Error('a feedback in the isolation walk')),
      },
      // T-1502: the eBay inbox. A vault read or an outbound write in the walk would be for B: each
      // fails.
      ebayService: {
        inbox: new EbayInboxRepository(main.db),
        feedback: new EbayFeedbackRepository(main.db),
        standards: new EbayStandardsRepository(main.db),
        vault: {
          mask: () => Promise.reject(new Error('a buyer mask in the isolation walk')),
          readFull: () => Promise.reject(new Error('a full read in the isolation walk')),
          readConversation: () => Promise.reject(new Error('a thread read in the isolation walk')),
          ingest: () => Promise.reject(new Error('a reply stored in the isolation walk')),
        },
        outbound: {
          enqueue: () => Promise.reject(new Error('an eBay write in the isolation walk')),
        },
        reads: new OrderReads(main.db),
        audit: new AuditLog(main.db),
        notifier: { resolve: () => Promise.reject(new Error('a notice in the isolation walk')) },
        feedbackCleared: () => Promise.reject(new Error('a feedback in the isolation walk')),
      },
      // T-1803: the Amazon inbox. A vault read, a write or a test email in the walk would be for B:
      // each fails.
      amazonMessages: {
        inbox: new AmazonInboxRepository(main.db),
        vault: {
          mask: () => Promise.reject(new Error('a buyer mask in the isolation walk')),
          readFull: () => Promise.reject(new Error('a full read in the isolation walk')),
          readConversation: () => Promise.reject(new Error('a thread read in the isolation walk')),
          readMessageFile: () => Promise.reject(new Error('a file read in the isolation walk')),
          ingest: () => Promise.reject(new Error('a reply stored in the isolation walk')),
        },
        connections: new ConnectionRepository(main.db, { environment: 'mock' }),
        accounts: new AmazonAccountRepository(main.db),
        outbound: {
          enqueue: () => Promise.reject(new Error('an Amazon reply in the isolation walk')),
        },
        queue: { send: () => Promise.reject(new Error('a test email in the isolation walk')) },
        reads: new OrderReads(main.db),
        audit: new AuditLog(main.db),
        notifier: { resolve: () => Promise.reject(new Error('a notice in the isolation walk')) },
      },
      // T-1201: shipping. A label job, a label merge or an Evri exchange in the walk would act for
      // B: each fails.
      shipping: {
        shipping: new ShippingRepository(main.db),
        vault: {
          mergeLabels: () => Promise.reject(new Error('a label merge in the isolation walk')),
          storedLabels: () => Promise.resolve({ label_ids: [] }),
          // T-1202: a mask or a slip's full read in the walk would be of B's buyer: each fails.
          mask: () => Promise.reject(new Error('a buyer mask in the isolation walk')),
          readFull: () => Promise.reject(new Error('a full read in the isolation walk')),
        },
        queue: { send: () => Promise.reject(new Error('a label job in the isolation walk')) },
        outbound: {
          dispatch: () => Promise.reject(new Error('a tracking re-send in the isolation walk')),
        },
        audit: new AuditLog(main.db),
        evri: {
          authoriseUrl: () => Promise.resolve(undefined),
          exchange: () => Promise.reject(new Error('an Evri exchange in the isolation walk')),
        },
        accounts: new ChannelAccountRepository(main.db),
        credentials: new AccountCredentials(
          main.db,
          new CredentialRepository({
            keyring: parseKeyring('secrets', generateKekLine(1)),
            logger,
          }),
        ),
        connections: new ConnectionRepository(main.db, { environment: 'mock' }),
        notifier: new Notifier({ store: new NotificationRepository(main.db) }),
      },
      // T-1101: the website connector and Disconnect. Storing an order or a product in the walk
      // would be a write to B: those steps fail.
      website: {
        connections: new WebsiteConnectionRepository(main.db),
        accounts: new ChannelAccountRepository(main.db),
        view: new ConnectionRepository(main.db, { environment: 'mock' }),
        credentials: new AccountCredentials(
          main.db,
          new CredentialRepository({
            keyring: parseKeyring('secrets', generateKekLine(1)),
            logger,
          }),
        ),
        audit: new AuditLog(main.db),
        tenancy,
        appOrigin: 'https://app.omnibridge.test',
        ingest: {
          steps: { sink: () => Promise.reject(new Error('a website order stored in the walk')) },
          orders: {
            orderIds: () => Promise.reject(new Error('a website order read in the walk')),
            asStored: () => Promise.reject(new Error('a website order read in the walk')),
            apply: () => Promise.reject(new Error('a website order stored in the walk')),
          },
        },
        products: {
          listings: {
            upsertDiscovered: () => Promise.reject(new Error('a product stored in the walk')),
          },
          mapped: () => Promise.reject(new Error('a mapping changed in the walk')),
        },
        disconnect: { listings: new CatalogueRepository(main.db), stock: stockEngine() },
        logger,
      },
      // T-0801: the catalogue. A mapping change in the walk would be a write to B: it fails.
      catalogue: {
        catalogue: new CatalogueRepository(main.db),
        audit: new AuditLog(main.db),
        mappingChanged: () => Promise.reject(new Error('a mapping changed in the isolation walk')),
      },
      // T-0901: the stock engine.
      stock: {
        engine: stockEngine(),
        catalogue: new CatalogueRepository(main.db),
        audit: new AuditLog(main.db),
      },
      // T-1002: orders. The stand-in vault masks nothing and refuses a full read: reaching it
      // with B's order would be the leak this walk looks for.
      orders: {
        reads: new OrderReads(main.db),
        vault: {
          mask: () => Promise.resolve({ records: [] }),
          readFull: () => Promise.reject(new Error('a full read in the isolation walk')),
          search: () => Promise.resolve({ matches: [], truncated: false }),
        },
        audit: new AuditLog(main.db),
        refunds: new RefundStock(main.db, stockEngine()),
      },
      // T-0504: the console, with a stand-in queue that holds one dead job of B's.
      platform: {
        console: new PlatformConsole(main.db),
        secrets: new AppSecretStore(
          main.db,
          new PlatformKeys(new AuthStore(main.db), parseKeyring('secrets', generateKekLine(1))),
        ),
        signingKey: new EbaySigningKeyStore(
          main.db,
          new PlatformKeys(new AuthStore(main.db), parseKeyring('secrets', generateKekLine(1))),
        ),
        // T-1801 (PLAT-2): authorisations out of 25 and the LWA secret dates; counts only.
        amazonApp: {
          count: new AmazonAppCount(main.db),
          secrets: new AppSecretStore(
            main.db,
            new PlatformKeys(new AuthStore(main.db), parseKeyring('secrets', generateKekLine(1))),
          ),
        },
        jobs: {
          overview: () =>
            Promise.resolve([
              { type: 'orders.export', queued: 1, active: 0, failed: 1, deadLetter: 1 },
            ]),
          deadLetters: () =>
            Promise.resolve([
              {
                id: b.job,
                type: 'orders.export',
                workspaceId: B,
                idempotencyKey: `${MARKER}-export`,
                deadLetteredAt: new Date(),
              },
            ]),
          redrive: () => Promise.resolve({ outcome: 'ok' as const, workspaceId: B }),
          lastHeartbeat: () => Promise.resolve(new Date()),
        },
        queue: { send: () => Promise.resolve({ id: randomUUID(), created: true }) },
        audit: new AuditLog(main.db),
        tenancy,
        checks,
        version: '0',
        logger,
      },
    });
  };

  /** Walks every route as `caller` (a session of workspace A) against workspace B (AT-1, AT-2). */
  async function walkAgainstB(server: ReturnType<typeof app>, caller: Record<string, string>) {
    // A valid link for B's file, signed for A's own session: only the tenant check can stop it.
    const link = signFileLink({ fileId: b.file, sessionId: 'session-a' }, linkKey);
    return walkIsolation({
      routes: contractRoutes,
      inject: async (req) => {
        const res = await server.inject({
          method: req.method as 'GET',
          url: req.url,
          headers: req.headers,
          ...(req.payload === undefined ? {} : { payload: req.payload as object }),
        });
        return { statusCode: res.statusCode, body: res.body };
      },
      anonymous: {},
      workspaceA: caller,
      againstB: {
        getHealth: {},
        getJob: { params: { id: b.job } },
        getFile: { params: { id: b.file }, query: { exp: link.exp, sig: link.sig } },
        listCompanies: {},
        // T-1804 (TEN-2): B's company is neither read with its address nor edited from A.
        getCompany: { params: { companyId: b.company } },
        updateCompany: { params: { companyId: b.company }, body: companyEdit },
        // T-0205 (TEN-9): goes into A's own workspace.
        addCompany: {
          body: { legal_name: 'Walker Ltd', trading_name: 'Walker', registered_address: address },
          searchText: true,
        },
        getWorkspaceSettings: {},
        // A's own settings: nothing of B's in the body (the snapshot proves B's are untouched).
        putWorkspaceSettings: { body: { group_midnight_grace_hours: 1 }, searchText: true },
        // T-0205 (TEN-9): A's own wizard, and a step is a word of the contract, no id of B's.
        getWorkspaceSetup: {},
        putWorkspaceSetupStep: {
          params: { step: 'users' },
          body: { skipped: true },
          fixedParams: true,
          searchText: true,
        },
        createWorkspace: { body: { name: `${MARKER} new` } },
        createCompany: {
          params: { workspaceId: B },
          body: { legal_name: `${MARKER} 2 Ltd`, trading_name: 'x', registered_address: address },
        },
        // Plain lists as A's admin: only A's events may come back, never B's.
        listAuditEvents: {},
        exportAuditEvents: {},
        getDeletionCertificate: { params: { id: b.account } },
        // Sign-in routes (T-0203): public ones may answer anything but must leak nothing of B;
        // the pre-MFA and signed-in ones refuse a workspace session.
        getCsrf: {},
        signIn: { body: { email: `${userB}@example.test`, password: MARKER } },
        verifyMfa: { body: { code: '123456' } },
        useRecoveryCode: { body: { code: MARKER } },
        startMfaEnrolment: {},
        confirmMfaEnrolment: { body: { code: '123456' } },
        forgotPassword: { body: { email: `${userB}@example.test` } },
        getPasswordReset: { params: { token: MARKER } },
        resetPassword: { body: { token: MARKER, password: 'a long enough password 1' } },
        getSession: {},
        listMyWorkspaces: {},
        chooseWorkspace: { body: { workspaceId: B } },
        enterPlatform: {},
        getTerms: {},
        acceptTerms: { body: { version: '2026-11-15' } },
        changePassword: { body: { currentPassword: MARKER, password: 'a long enough password 1' } },
        signOut: {},
        signOutEverywhere: {},
        // Users (T-0204): B's members, invites and reviews, and a platform route.
        listUsers: {},
        inviteUser: {
          body: { email: 'walker@example.test', role: 'child', tabs: [], companyIds: [b.company] },
        },
        revokeInvite: { params: { inviteId: b.invite } },
        setUserAccess: {
          params: { userId: userB },
          body: { role: 'child', tabs: ['orders'], companyIds: [b.company] },
        },
        removeUser: { params: { userId: userB } },
        listAccessReviews: {},
        completeAccessReview: { params: { reviewId: b.review } },
        inviteFirstAdmin: { params: { workspaceId: B }, body: { email: 'walker@example.test' } },
        revokeFirstAdminInvites: { params: { workspaceId: B } },
        getInvite: { params: { token: `${MARKER}-not-a-real-token` } },
        acceptInvite: {
          body: {
            token: `${MARKER}-not-a-real-token`,
            name: MARKER,
            password: 'a long enough password 1',
          },
        },
        // Open sign-up (T-0205, TEN-8): public, and B's admin's email tells nothing.
        getSignup: {},
        startSignup: { body: { email: `${userB}@example.test` } },
        getSignupLink: { params: { token: `${MARKER}-not-a-real-token` } },
        completeSignup: {
          body: {
            token: `${MARKER}-not-a-real-token`,
            workspaceName: MARKER,
            name: MARKER,
            password: 'a long enough password 1',
          },
        },
        // Erasure and access requests (T-0404): B's request cannot be confirmed from A.
        createErasureRequest: {
          body: { identifiers: { email: 'walker@example.test' } },
          searchText: true,
        },
        listErasureRequests: {},
        confirmErasureRequest: { params: { id: b.erasure } },
        // T-0408: nor withdrawn from A.
        withdrawErasureRequest: { params: { id: b.erasure }, body: { reason: 'other' } },
        // T-0410 (A-006): nor retried from A.
        retryErasureRequest: { params: { id: b.erasure } },
        exportSubjectAccess: {
          body: { identifiers: { email: 'walker@example.test' } },
          searchText: true,
        },
        // Notifications (T-0501): only A's own come back; B's cannot be marked from A.
        listNotifications: {},
        countUnreadNotifications: {},
        markNotificationRead: { params: { id: b.notification } },
        markAllNotificationsRead: {},
        // Platform notices: a workspace session is refused.
        listPlatformNotifications: {},
        countUnreadPlatformNotifications: {},
        markPlatformNotificationRead: { params: { id: b.notification } },
        markAllPlatformNotificationsRead: {},
        // T-0502: a user's own email choices only.
        getEmailPreferences: {},
        // The body is a type code, no id of B's, so it cannot aim at B (any status; the snapshot
        // of B and the leak check still apply).
        setEmailPreferences: {
          body: { items: [{ type: 'reminders.due', email: true }] },
          searchText: true,
        },
        // The platform console (T-0504): a workspace session is refused on every route.
        listConsoleWorkspaces: {},
        suspendWorkspace: { params: { workspaceId: B } },
        reactivateWorkspace: { params: { workspaceId: B } },
        archiveWorkspace: { params: { workspaceId: B } },
        setWorkspaceModules: { params: { workspaceId: B }, body: { website_connector: true } },
        getPlatformFlags: {},
        setPlatformFlags: { body: { public_signup: false } },
        getQueueOverview: {},
        listDeadLetters: {},
        redriveDeadLetter: { params: { type: 'orders.export', id: b.job } },
        listApiUsage: {},
        listCredentialExpiry: {},
        getPlatformHealth: {},
        getIncidentBanner: {},
        setIncidentBanner: { body: { message: 'Walker banner', severity: 'info' } },
        clearIncidentBanner: {},
        listAppSecrets: {},
        setAppSecret: {
          params: { name: 'ads.client_id', slot: 'current' },
          body: { value: 'walker-value' },
        },
        promoteAppSecret: { params: { name: 'ads.client_id' } },
        getEbaySigningKey: {},
        requestEbaySigningKey: {},
        getMaintenance: {},
        setMaintenance: { body: { maintenance: false } },
        getLiveApiUsage: {},
        // T-1503 (EBAY-11): the eBay termination is platform-wide, no workspace in its call.
        getEbayTermination: {},
        startEbayTermination: { body: { confirm: 'TERMINATE EBAY' } },
        getEbayTerminationCertificate: {},
        // M18 (AMZ-2, AMZ-10): counts and dates of the platform's own Amazon app.
        getAmazonApp: {},
        // T-2101 (PLAT-3): the platform audit, aimed at what was done to B.
        listPlatformAudit: { query: { workspace_id: B } },
        // Connections (M07): B's account cannot be read, paused or authorised from A.
        listConnections: {},
        listAccountStates: {},
        getConnection: { params: { accountId: b.account } },
        setKillSwitch: { params: { accountId: b.account }, body: { paused: true } },
        startAuthorisation: { params: { accountId: b.account } },
        // Public: the state names nothing of B's; any status, the leak check still runs.
        oauthCallback: { params: { provider: 'ebay' }, query: { state: MARKER, code: MARKER } },
        // EBAY-3's RuName URLs: public, and the same state rules.
        ebayConnectCallback: { query: { state: MARKER, code: MARKER } },
        ebayConnectDeclined: { query: { state: MARKER } },
        // M18 Amazon: never a new account under B's company, never B's account details; the two
        // public pages follow the same state rules.
        connectAmazon: { body: { company_id: b.company, display_name: 'Walker shop' } },
        getAmazonConnection: { params: { accountId: b.amazon } },
        // T-1802: A's own Amazon accounts only, and B's account is never switched from A.
        getAmazonHealth: { query: { company_id: b.company } },
        getAmazonThresholds: {},
        // The workspace's own form: it names nothing of B's.
        updateAmazonThresholds: { body: amazonThresholds, searchText: true },
        listAmazonFeedback: { query: { channel_account_id: b.amazon } },
        clearAmazonFeedbackText: { params: { feedbackId: b.amazonFeedback } },
        getReviewRequests: { query: { company_id: b.company } },
        updateReviewRequests: {
          params: { accountId: b.amazon },
          body: { enabled: true, excluded_skus: [] },
        },
        // T-1502: B's conversations, feedback and eBay account do not exist for A.
        listEbayConversations: { query: { channel_account_id: b.account } },
        viewEbayConversation: { params: { conversationId: b.conversation } },
        replyEbayConversation: {
          params: { conversationId: b.conversation },
          body: { client_ref: randomUUID(), text: 'From the walk' },
        },
        updateEbayConversation: {
          params: { conversationId: b.conversation },
          body: { read: true },
        },
        getReplyTemplates: {},
        // The workspace's own list: it names nothing of B's.
        updateReplyTemplates: { body: { templates: [] }, searchText: true },
        listEbayFeedback: { query: { channel_account_id: b.account } },
        getEbayFeedbackCounts: { query: { company_id: b.company } },
        replyEbayFeedback: { params: { feedbackId: b.feedback }, body: { text: 'From the walk' } },
        clearEbayFeedbackText: { params: { feedbackId: b.feedback } },
        getEbayHealth: { query: { company_id: b.company } },
        // T-1803: B's Amazon conversations, files and message address do not exist for A.
        listAmazonConversations: { query: { channel_account_id: b.amazon } },
        viewAmazonConversation: { params: { conversationId: b.amazonConversation } },
        replyAmazonConversation: {
          params: { conversationId: b.amazonConversation },
          body: { client_ref: randomUUID(), text: 'From the walk' },
        },
        updateAmazonConversation: {
          params: { conversationId: b.amazonConversation },
          body: { read: true },
        },
        downloadAmazonAttachment: {
          params: { conversationId: b.amazonConversation, attachmentId: b.amazonFile },
        },
        getAmazonMessaging: { params: { accountId: b.amazon } },
        startAmazonMessaging: { params: { accountId: b.amazon } },
        testAmazonMessaging: { params: { accountId: b.amazon } },
        amazonConnectLogin: {
          query: {
            amazon_callback_uri: 'https://sellercentral.amazon.co.uk/apps/authorize/confirm/x',
            amazon_state: MARKER,
          },
        },
        amazonConnectCallback: { query: { state: MARKER, spapi_oauth_code: MARKER } },
        // M19 Amazon Ads: nothing of B's profiles, campaigns, edits, settings or rules is read or
        // changed from A. Rules answer 404 until T-1903.
        connectAmazonAds: { body: { company_id: b.company, display_name: 'Walker adverts' } },
        amazonAdsConnectCallback: { query: { state: MARKER, code: MARKER } },
        getAmazonAdsConnection: { params: { accountId: b.ads } },
        refreshAmazonAdsProfiles: { params: { accountId: b.ads } },
        setAmazonAdsProfiles: {
          params: { accountId: b.ads },
          body: { profiles: [{ amazon_profile_id: '87654321', amazon_account_id: b.amazon }] },
        },
        listAdsProfiles: { query: { company_id: b.company } },
        getAdsSummary: { query: { company_id: b.company } },
        listAdsCampaigns: { query: { company_id: b.company } },
        getAdsCampaign: { params: { campaignId: b.adsCampaign } },
        listAdsAdGroups: { query: { company_id: b.company } },
        listAdsTargets: { query: { company_id: b.company } },
        listAdsNegatives: { query: { company_id: b.company } },
        listAdsSearchTerms: { query: { company_id: b.company } },
        listAdsProducts: { query: { company_id: b.company } },
        previewAdsEdits: { body: { edits: [adsEdit(b.adsCampaign)] } },
        sendAdsEdits: { body: { edits: [adsEdit(b.adsCampaign)], confirmed: true } },
        listAdsChanges: { query: { company_id: b.company } },
        listAdsListings: { query: { profile_id: b.adsProfile } },
        createAdsCampaign: {
          body: {
            targeting: 'auto',
            profile_id: b.adsProfile,
            name: 'Walker',
            daily_budget_pence: 100,
            start_date: '2027-01-01',
            ad_group_name: 'Walker',
            default_bid_pence: 10,
            listing_ids: [catalogueB.listing],
            switch_on: false,
          },
        },
        listAdsCampaignDrafts: { query: { company_id: b.company } },
        getAdsCampaignDraft: { params: { draftId: b.account } },
        resumeAdsCampaignDraft: { params: { draftId: b.account } },
        listAdsNegativeSuggestions: { query: { company_id: b.company } },
        getAdsSettings: {},
        // A's own settings: nothing of B's in the body (the snapshot proves B's are untouched).
        putAdsSettings: {
          body: {
            negative_min_spend_pence: 1000,
            negative_days: 30,
            provisional_days: 14,
            rule_wait_days: 7,
            rule_max_changes: 100,
            expected_version: 0,
          },
          searchText: true,
        },
        importAdsReport: {
          body: { company_id: b.company, report: 'campaigns', csv: 'Date', dry_run: true },
        },
        listAdsRules: { query: { company_id: b.company } },
        createAdsRule: { body: { profile_id: b.adsProfile, ...adsRule } },
        updateAdsRule: { params: { ruleId: b.account }, body: { ...adsRule, expected_version: 1 } },
        deleteAdsRule: { params: { ruleId: b.account } },
        orderAdsRules: { body: { profile_id: b.adsProfile, rule_ids: [b.account] } },
        switchAdsRule: { params: { ruleId: b.account }, body: { on: true, expected_version: 1 } },
        dryRunAdsRule: { params: { ruleId: b.account }, body: { expected_version: 1 } },
        listAdsRuleRuns: { query: { company_id: b.company } },
        getAdsRuleRun: { params: { runId: b.account } },
        // SAFE-1: a bulk write cannot name B's account, nor use a token A never got.
        previewBulkWrite: {
          body: { action: 'stock_push', channel_account_ids: [b.account, randomUUID()] },
        },
        confirmBulkWrite: { body: { token: `${MARKER}-not-a-real-bulk-token` } },
        // Catalogue (M08): workspace-shared, so A reads only its own; B's SKUs and listings are
        // neither read nor changed from A (T-0801 seeds B's rows; until then the routes are 404).
        listMasterSkus: {},
        getMasterSku: { params: { skuId: catalogueB.sku } },
        createMasterSku: {
          body: {
            sku: `${MARKER}-bundle`,
            title: 'Walker bundle',
            short_description: 'Walker bundle',
            weight_g: 100,
            bundle: { component_id: catalogueB.sku, pack_size: 2 },
          },
        },
        updateMasterSku: { params: { skuId: catalogueB.sku }, body: { title: MARKER } },
        listManufacturers: {},
        listVatRates: {},
        createVatRate: {
          body: { vat_type: 'standard', rate_bp: 2000, effective_from: '2030-01-01' },
          searchText: true,
        },
        listCogs: { params: { skuId: catalogueB.sku } },
        setCogs: {
          params: { skuId: catalogueB.sku },
          body: { cogs_pence: 100, effective_from: '2026-01-01' },
        },
        importCogs: {
          body: {
            csv: `sku,cogs,effective_from
${MARKER},1.00,2026-01-01`,
            dry_run: true,
          },
          searchText: true,
        },
        listListings: {},
        mapListing: {
          params: { listingId: catalogueB.listing },
          body: { master_sku_id: catalogueB.sku },
        },
        unmapListing: { params: { listingId: catalogueB.listing } },
        importMappings: {
          body: {
            csv: `listing_id,sku
${catalogueB.listing},${MARKER}`,
            dry_run: true,
          },
          searchText: true,
        },
        exportMappings: {},
        // Stock (M09): workspace-shared like the catalogue. B's SKU, listing and account are
        // neither read nor moved from A (T-0901 builds the routes; until then they are 404).
        listStock: {},
        getStock: { params: { skuId: catalogueB.sku } },
        listMovements: { query: { sku_id: catalogueB.sku } },
        exportMovements: { query: { sku_id: catalogueB.sku } },
        stockIn: {
          params: { skuId: catalogueB.sku },
          body: { quantity: 5, notes: MARKER, client_ref: randomUUID() },
        },
        adjustStock: {
          params: { skuId: catalogueB.sku },
          body: { delta: -1, reason: 'other', text: MARKER, client_ref: randomUUID() },
        },
        importStockTake: {
          body: {
            csv: `sku,on_hand
${MARKER}-SKU,99`,
            dry_run: true,
          },
          searchText: true,
        },
        listBuffers: {},
        setAccountBuffer: { params: { accountId: b.account }, body: { buffer: 3 } },
        setListingBuffer: { params: { listingId: catalogueB.listing }, body: { buffer: 2 } },
        saveAllocation: {
          params: { skuId: catalogueB.sku },
          body: {
            version: 0,
            listings: [{ listing_id: catalogueB.listing, mode: 'manual', manual_qty: 1 }],
          },
        },
        backToAuto: { params: { skuId: catalogueB.sku }, body: {} },
        // Orders (M10): company-scoped. B's account, orders and group are never read or changed
        // from A: a filter on B's account is a 404, never an empty list.
        listOrders: { query: { channel_account_id: b.account } },
        searchOrders: { query: { channel_account_id: b.account }, body: { buyer_name: MARKER } },
        exportOrders: { query: { channel_account_id: b.account } },
        getOrder: { params: { orderId: ordersB.first } },
        viewOrderCustomer: { params: { orderId: ordersB.first } },
        setOrderNotes: { params: { orderId: ordersB.first }, body: { notes: MARKER } },
        listReturns: { query: { channel_account_id: b.account } },
        returnRefundToStock: { params: { orderId: ordersB.first, refundId: ordersB.refund } },
        dismissOrderGroup: { params: { groupId: ordersB.group }, body: { reason: MARKER } },
        removeOrderGroupMember: {
          params: { groupId: ordersB.group, orderId: ordersB.second },
          body: { reason: MARKER },
        },
        // Website connector and Disconnect (M11): B's account is never set up, read, changed or
        // disconnected from A; a push to B's connection ID never stores anything.
        createWebsiteConnection: {
          body: {
            company_id: b.company,
            display_name: MARKER,
            base_url: 'https://website.example.test',
            outbound_api_key: `${MARKER}-outbound-key`,
          },
        },
        getWebsiteSettings: { params: { accountId: b.website } },
        updateWebsiteSettings: {
          params: { accountId: b.website },
          body: { base_url: 'https://website.example.test' },
        },
        reissueWebsiteKeys: { params: { accountId: b.website } },
        disconnectAccount: { params: { accountId: b.website } },
        websitePushOrder: { params: { connectionId: b.website }, body: websiteOrder(MARKER) },
        websiteCancelOrder: {
          params: { connectionId: b.website, externalOrderId: MARKER },
          body: { cancelledAt: '2026-11-20T10:00:00Z', reason: MARKER },
        },
        websiteRefundOrder: {
          params: { connectionId: b.website, externalOrderId: MARKER },
          body: {
            refundId: MARKER,
            amountGross: 100,
            reason: MARKER,
            refundedAt: '2026-11-20T10:00:00Z',
          },
        },
        websitePushProducts: {
          params: { connectionId: b.website },
          body: { products: [{ externalSku: MARKER, title: MARKER }] },
        },
        // Shipping (M12): B's carrier account, costs, orders, groups, shipments and parcels are
        // never read, bought for, voided or changed from A.
        listCarrierAccounts: {},
        getEvriAuthoriseUrl: {},
        connectEvri: {
          body: { company_id: b.company, display_name: MARKER, auth_code: EVRI_CODE },
        },
        reauthoriseEvri: { params: { accountId: shipB.carrier }, body: { auth_code: EVRI_CODE } },
        getServiceCosts: { params: { accountId: shipB.carrier } },
        putServiceCosts: {
          params: { accountId: shipB.carrier },
          body: { items: [{ service_code: 'standard', cost_pence: 1, vat_rate_bp: 2000 }] },
        },
        getShippingSettings: {},
        putShippingSettings: {
          body: {
            auto_dispatch_on_label: false,
            label_format: 'DEFAULT',
            packaging_allowance_g: 1,
            packing_slip_enabled: true,
            tracking_hold_minutes: 1,
          },
          // A's own settings: nothing of B's in the body (the snapshot proves B's are untouched).
          searchText: true,
        },
        getShippingRules: {},
        putShippingRules: { body: { items: [] }, searchText: true },
        getShippingDesk: { query: { channel_account_id: b.account } },
        createLabels: {
          body: {
            orders: [
              {
                order_id: ordersB.first,
                carrier_account_id: shipB.carrier,
                service_code: 'standard',
                parcels: [{ weight_g: 500 }],
              },
            ],
          },
        },
        shipTogether: {
          body: {
            group_id: ordersB.group,
            order_ids: [ordersB.first, ordersB.second],
            carrier_account_id: shipB.carrier,
            service_code: 'standard',
            parcels: [{ weight_g: 500 }],
          },
        },
        getLabelBatch: { params: { batchId: shipB.batch } },
        printLabels: { body: { shipment_ids: [shipB.shipment] } },
        getShipment: { params: { shipmentId: shipB.shipment } },
        reprintShipment: { params: { shipmentId: shipB.shipment } },
        voidShipment: { params: { shipmentId: shipB.shipment } },
        listReconcile: {},
        markReconciled: { params: { parcelId: shipB.parcel } },
        confirmAddressCheck: { params: { orderId: ordersB.first } },
        packingSlips: { body: { order_ids: [ordersB.first] } },
        listOrderTracking: { params: { orderId: ordersB.first } },
        resendTracking: { params: { pushId: shipB.parcel } },
        // Finance I (M16): company data of B's is neither read, added to, moved nor deleted from A,
        // and B's suppliers and categories cannot be named from A.
        listExpenseCategories: {},
        listSuppliers: {},
        createSupplier: { body: { name: 'Walker supplier' }, searchText: true },
        updateSupplier: { params: { supplierId: financeB.supplier }, body: { name: 'Walker' } },
        getSupplierBankDetails: { params: { supplierId: financeB.supplier } },
        setSupplierBankDetails: {
          params: { supplierId: financeB.supplier },
          body: { bank_details: null },
        },
        listExpenses: { query: { company_id: b.company } },
        getExpense: { params: { expenseId: financeB.expense } },
        createExpense: {
          body: {
            company_id: b.company,
            reason: 'Walker aims at workspace B',
            supplier: { id: financeB.supplier },
            category: { id: financeB.category },
            invoice_date: '2026-12-01',
            money: { basis: 'inclusive', amount_pence: 1200, vat_rate_bp: 2000 },
          },
        },
        updateExpense: { params: { expenseId: financeB.expense }, body: { notes: 'Walker' } },
        moveExpenseCompany: {
          params: { expenseId: financeB.expense },
          body: { company_id: a.company, reason: 'Walker aims at workspace B' },
        },
        markExpensePaid: {
          params: { expenseId: financeB.expense },
          body: { paid_date: '2026-12-01' },
        },
        deleteExpense: { params: { expenseId: financeB.expense } },
        uploadExpenseAttachment: {
          params: { expenseId: financeB.expense },
          body: { filename: 'walker.pdf', content_base64: 'JVBERi0xLjQK' },
        },
        getExpenseAttachmentLink: {
          params: { expenseId: financeB.expense, attachmentId: financeB.attachment },
        },
        deleteExpenseAttachment: {
          params: { expenseId: financeB.expense, attachmentId: financeB.attachment },
        },
        // The preview repeats what was typed, so the text carries nothing of B's.
        previewExpenseImport: {
          body: { text: 'company,supplier\nWalker,Walker', format: 'csv' },
          searchText: true,
        },
        commitExpenseImport: {
          body: { text: 'company,supplier\nWalker,Walker', format: 'csv' },
          searchText: true,
        },
        getExpenseImportTemplate: {},
        listRecurringExpenses: { query: { company_id: b.company } },
        createRecurringExpense: {
          body: {
            company_id: b.company,
            reason: 'Walker aims at workspace B',
            supplier: { id: financeB.supplier },
            category: { id: financeB.category },
            money: { basis: 'inclusive', amount_pence: 1200, vat_rate_bp: 2000 },
            frequency: 'monthly',
            start_date: '2026-12-01',
          },
        },
        updateRecurringExpense: {
          params: { recurringId: financeB.recurring },
          body: { notes: 'Walker' },
        },
        pauseRecurringExpense: { params: { recurringId: financeB.recurring } },
        resumeRecurringExpense: { params: { recurringId: financeB.recurring } },
        endRecurringExpense: { params: { recurringId: financeB.recurring } },
        listEmployees: { query: { company_id: b.company } },
        createEmployee: {
          body: {
            company_id: b.company,
            name: 'Walker',
            reference: 'W-1',
            role: 'Walker',
            work_mode: 'remote',
            start_date: '2026-12-01',
          },
        },
        updateEmployee: { params: { employeeId: financeB.employee }, body: { role: 'Walker' } },
        listPayroll: { query: { company_id: b.company } },
        createPayrollRecord: {
          body: {
            employee_id: financeB.employee,
            month: '2026-12',
            payment_date: '2026-12-31',
            total_cost_pence: 200_000,
            net_paid_pence: 150_000,
          },
        },
        updatePayrollRecord: {
          params: { payrollId: financeB.payroll },
          body: { net_paid_pence: 1 },
        },
        deletePayrollRecord: { params: { payrollId: financeB.payroll } },
        // T-1701: B's fees, payouts and transfers do not exist for A.
        listFinanceSources: { query: { company_id: b.company } },
        listChannelFees: { query: { company_id: b.company, channel_account_id: b.amazon } },
        listFeeTypes: {},
        setFeeType: { params: { feeTypeId: moneyB.feeType }, body: { treatment: 'no_vat' } },
        listChannelInvoiceVat: { query: { company_id: b.company, channel_account_id: b.amazon } },
        setChannelInvoiceVat: {
          params: { accountId: b.amazon, month: '2026-12' },
          body: { invoice_vat_pence: 1 },
        },
        listPayouts: { query: { company_id: b.company, channel_account_id: b.amazon } },
        getPayout: { params: { payoutId: moneyB.payout } },
        listTransfers: { query: { company_id: b.company } },
        getTransfer: { params: { transferId: moneyB.transfer } },
        createTransfer: {
          body: {
            client_ref: randomUUID(),
            from_company_id: b.company,
            to_company_id: moneyB.second,
            type: 'other',
            transfer_date: '2026-12-01',
            description: 'Walker',
            lines: [{ description: 'Walker', net_pence: 100, vat_treatment: 'internal' }],
          },
        },
        updateTransfer: {
          params: { transferId: moneyB.transfer },
          body: {
            expected_version: 1,
            reason: 'Walker aims at workspace B',
            description: 'Walker',
          },
        },
        deleteTransfer: {
          params: { transferId: moneyB.transfer },
          body: { expected_version: 1, reason: 'Walker aims at workspace B' },
        },
        decideTransferDraft: {
          params: { transferId: moneyB.transfer },
          body: { expected_version: 1, decision: 'confirm' },
        },
        downloadTransferPdf: { params: { transferId: moneyB.transfer, version: '1' } },
        // T-1702: nor do its VAT periods, figures, reports and settings.
        listVatPeriods: { params: { companyId: b.company } },
        confirmVatCycle: { params: { companyId: b.company }, body: { cycle: 'monthly' } },
        getVatSettlement: {
          params: { companyId: b.company },
          query: { from: '2026-10-01', to: '2026-12-31' },
        },
        listVatRows: {
          params: { companyId: b.company },
          query: { from: '2026-10-01', to: '2026-12-31', line: 'expenses_vat' },
        },
        fileVatPeriod: {
          params: { companyId: b.company },
          body: { from: '2026-07-01', to: '2026-09-30', figures_key: '0'.repeat(64) },
        },
        unlockVatPeriod: {
          params: { companyId: b.company },
          body: { from: '2026-07-01', to: '2026-09-30', reason: 'Walker aims at workspace B' },
        },
        getProfitAndLoss: {
          query: { company_id: b.company, from: '2026-12-01', to: '2026-12-31' },
        },
        listProfitAndLossRows: {
          query: {
            company_id: b.company,
            from: '2026-12-01',
            to: '2026-12-31',
            line: 'expenses',
          },
        },
        exportFinanceReport: {
          params: { report: 'expenses' },
          query: { company_id: b.company, from: '2026-12-01', to: '2026-12-31' },
        },
        exportExpenseAttachments: {
          query: { company_id: b.company, from: '2026-12-01', to: '2026-12-31' },
        },
        exportXeroJournals: {
          params: { companyId: b.company },
          query: { from: '2026-12-01', to: '2026-12-31' },
        },
        getXeroAccounts: { params: { companyId: b.company } },
        updateXeroAccounts: {
          params: { companyId: b.company },
          body: { lines: [{ line: 'sales', code: '200' }] },
        },
        getFinanceSettings: {},
        updateFinanceSettings: {
          body: { cost_basis: 'purchases' },
          // A's own settings: nothing of B's in the body (the snapshot proves B's are untouched).
          searchText: true,
        },
        setChannelVat: {
          params: { accountId: b.amazon },
          body: { accounting: 'marketplace_accounts_for_vat', from: '2026-12-01' },
        },
        // T-1401: B's reminders and notes do not exist for A.
        listReminders: {},
        listReminderAssignees: {},
        getReminder: { params: { reminderId: b.reminder } },
        createReminder: {
          body: {
            title: 'Walker',
            due_date: '2027-01-31',
            due_time: '09:00',
            recurrence: 'none',
            assignee_id: userB,
          },
        },
        updateReminder: {
          params: { reminderId: b.reminder },
          body: {
            title: 'Walker',
            due_date: '2027-01-31',
            due_time: '09:00',
            recurrence: 'none',
            assignee_id: userB,
            expected_version: 1,
          },
        },
        completeReminder: { params: { reminderId: b.reminder }, body: { expected_version: 1 } },
        snoozeReminder: {
          params: { reminderId: b.reminder },
          body: { expected_version: 1, until: 'hour' },
        },
        deleteReminder: { params: { reminderId: b.reminder } },
        listNotes: {},
        getNote: { params: { noteId: b.note } },
        // A note of A's own: nothing of B's in the body (the snapshot proves B's are untouched).
        createNote: { body: { title: 'Walker', body: 'Walker' }, searchText: true },
        updateNote: {
          params: { noteId: b.note },
          body: { title: 'Walker', body: 'Walker', shared: true, expected_version: 1 },
        },
        deleteNote: { params: { noteId: b.note } },
        // T-2001, T-2002: B's figures, clusters and orders do not exist for A.
        getProfitSummary: {},
        listProfitBreakdown: { query: { by: 'channel_account', company_id: b.company } },
        exportProfitBreakdown: { query: { by: 'sku', company_id: b.company } },
        listProfitClusters: {},
        createProfitCluster: { body: { name: 'Walker', channel_account_ids: [b.amazon] } },
        updateProfitCluster: {
          params: { clusterId: b.cluster },
          body: { name: 'Walker', channel_account_ids: [b.amazon], expected_version: 1 },
        },
        deleteProfitCluster: { params: { clusterId: b.cluster } },
        getOrderProfit: { params: { orderId: ordersB.first } },
        listForecast: {},
        exportForecast: {},
        getHome: {},
        listHomeOrders: { query: { provider: 'amazon', company_id: b.company } },
        // eBay webhook (T-0602): unconfigured here, so it answers 503 or 401 and leaks nothing.
        ebayAccountDeletionChallenge: { query: { challenge_code: MARKER } },
        ebayAccountDeletion: {
          body: { metadata: { topic: MARKER }, notification: { userId: userB } },
        },
      },
      markers: [
        MARKER,
        B,
        b.company,
        b.job,
        b.file,
        b.invite,
        b.review,
        b.erasure,
        b.notification,
        userB,
        catalogueB.sku,
        catalogueB.listing,
        financeB.supplier,
        financeB.category,
        financeB.expense,
        financeB.attachment,
        financeB.recurring,
        financeB.employee,
        financeB.payroll,
        '87654321',
        b.amazon,
        b.ads,
        b.adsProfile,
        b.adsCampaign,
        b.amazonConversation,
        b.amazonFile,
        AMAZON_TOKEN_B,
        SELLER_B,
      ],
    });
  }

  it('[TEN-1][AT-1] route walker: no cross-workspace read or write on any route', async () => {
    const server = app();
    const sessionA = sessionHeaders({ workspaceId: A, userId: userA, sessionId: 'session-a' });
    const workspacesBefore = (await platformPool.query('SELECT id FROM app.workspaces')).rowCount;
    const before = await snapshotB();

    const outcomes = await walkAgainstB(server, sessionA);

    console.info(
      `route walker: ${String(outcomes.length / 2)} routes walked, ${String(outcomes.length)} calls`,
    );
    expect(new Set(outcomes.map((o) => o.route))).toEqual(new Set(contractRoutes.map((r) => r.id)));
    expect(outcomes.filter((o) => !o.ok)).toEqual([]);
    expect(await snapshotB()).toBe(before);
    expect((await platformPool.query('SELECT id FROM app.workspaces')).rowCount).toBe(
      workspacesBefore,
    );
    await server.close();
  });

  it('[TEN-1][AT-2] route walker re-run as a child with no ticks: nothing of B, nothing written', async () => {
    const server = app();
    const child = sessionHeaders({ workspaceId: A, userId: childA, sessionId: 'session-child' });
    const before = await snapshotB();
    const outcomes = await walkAgainstB(server, child);
    expect(new Set(outcomes.map((o) => o.route))).toEqual(new Set(contractRoutes.map((r) => r.id)));
    expect(outcomes.filter((o) => !o.ok)).toEqual([]);
    expect(await snapshotB()).toBe(before);
    // And of A, a child with nothing ticked sees no company at all (PERM-6, invariant 4).
    const companies = await server.inject({ method: 'GET', url: '/api/companies', headers: child });
    expect(companies.json()).toEqual({ items: [] });
    await server.close();
  });

  it('[TEN-1] the walked routes work for their own workspace and for a platform admin', async () => {
    // Positive controls, so the walker cannot pass because every call fails.
    const server = app();
    const sessionA = sessionHeaders({ workspaceId: A, userId: userA, sessionId: 'session-a' });
    const own = await server.inject({
      method: 'GET',
      url: `/api/jobs/${a.job}`,
      headers: sessionA,
    });
    expect(own.statusCode).toBe(200);
    const list = await server.inject({ method: 'GET', url: '/api/companies', headers: sessionA });
    // T-0205: the walk above added a company of A's own. Anything else in the list is a leak.
    const companies = list.json<{ items: { id: string; legal_name: string }[] }>().items;
    expect(companies.filter((c) => c.legal_name !== 'Walker Ltd').map((c) => c.id)).toEqual([
      a.company,
    ]);
    // T-0801: A's own Master SKU answers 200, and A's catalogue list holds only it.
    const sku = await server.inject({
      method: 'GET',
      url: `/api/catalogue/skus/${a.sku}`,
      headers: sessionA,
    });
    expect(sku.statusCode).toBe(200);
    const skus = await server.inject({
      method: 'GET',
      url: '/api/catalogue/skus',
      headers: sessionA,
    });
    expect(skus.json<{ items: { id: string }[] }>().items.map((i) => i.id)).toEqual([a.sku]);

    const created = await server.inject({
      method: 'POST',
      url: '/api/platform/workspaces',
      headers: platformHeaders(admin),
      payload: { name: 'Created by platform' },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    const company = await server.inject({
      method: 'POST',
      url: `/api/platform/workspaces/${id}/companies`,
      headers: platformHeaders(admin),
      payload: { legal_name: 'New Ltd', trading_name: 'New', registered_address: address },
    });
    expect(company.statusCode).toBe(201);
    const missing = await server.inject({
      method: 'POST',
      url: `/api/platform/workspaces/${randomUUID()}/companies`,
      headers: platformHeaders(admin),
      payload: { legal_name: 'Nowhere Ltd', trading_name: 'Nowhere', registered_address: address },
    });
    expect(missing.statusCode).toBe(404);
    // The platform answer carries ids only, never the workspace's business data (PLAT-3).
    expect(Object.keys(company.json<object>())).toEqual(['id']);
    await server.close();
  });
  it('[TEN-2][PERM-5][AUD-1] an admin reads and edits their own company, audited; nobody else can', async () => {
    const server = app();
    const sessionA = sessionHeaders({ workspaceId: A, userId: userA, sessionId: 'session-a' });
    const child = sessionHeaders({ workspaceId: A, userId: childA, sessionId: 'session-child' });
    const call = (method: 'GET' | 'PUT', headers: Record<string, string>, id = a.company) =>
      server.inject({
        method,
        url: `/api/companies/${id}`,
        headers,
        ...(method === 'PUT' ? { payload: companyEdit } : {}),
      });
    const events = async () =>
      (
        await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
          new AuditLog(main.db).list(ctx, { action: 'company.edited' }, { limit: 10 }),
        )
      ).items;

    const form = await call('GET', sessionA);
    expect(form.statusCode).toBe(200);
    expect(form.json()).toMatchObject({
      id: a.company,
      legal_name: 'A Ltd',
      registered_address: { ...address, country: 'GB' },
    });
    for (const method of ['GET', 'PUT'] as const) {
      expect((await call(method, {})).statusCode, method).toBe(401);
      expect((await call(method, child)).statusCode, method).toBe(403);
      expect((await call(method, sessionA, b.company)).statusCode, method).toBe(404);
    }
    expect(await events()).toEqual([]);

    const saved = await call('PUT', sessionA);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({
      id: a.company,
      ...companyEdit,
      registered_address: { ...companyEdit.registered_address, country: 'GB' },
      vat_period: 'stagger_1',
      is_fulfilment_provider: true,
      is_purchasing_company: true,
    });
    expect((await call('GET', sessionA)).json()).toEqual(saved.json());

    // Who, which company, and only what changed.
    const [event, ...more] = await events();
    expect(more).toEqual([]);
    expect(event).toMatchObject({ entityType: 'company', entityId: a.company });
    expect(event?.before).toEqual({
      legal_name: 'A Ltd',
      trading_name: 'A',
      company_number: null,
      vat_number: null,
      registered_office: [address.line1, address.city, address.postcode, 'GB'],
      badge_colour: '#0F6B66',
    });
    expect(event?.after).toMatchObject({
      legal_name: companyEdit.legal_name,
      registered_office: ['2 New Street', 'Unit 2', 'Newtown', 'NE1 1ST', 'GB'],
    });
    // Saving the form with nothing changed is not an edit.
    expect((await call('PUT', sessionA)).statusCode).toBe(200);
    expect(await events()).toHaveLength(1);
    await server.close();
  });

  it('[AT-1][AT-2][SEC-3][AMZ-6][AMZ-7] the Amazon routes run their real handlers: B’s account is 404 to A, 403 to a child, 401 to anyone else, and a return A did not start stores nothing', async () => {
    const server = app();
    const session = (workspaceId: string, userId: string) =>
      sessionHeaders({ workspaceId, userId, sessionId: `session-${userId}` });
    const callers = [
      [{}, 401],
      [session(A, childA), 403],
      [session(A, userA), 404],
    ] as const;
    const read = { method: 'GET', url: `/api/connections/${b.amazon}/amazon` } as const;
    const connect = (companyId: string) =>
      ({
        method: 'POST',
        url: '/api/connections/amazon',
        payload: { company_id: companyId, display_name: 'Walker shop' },
      }) as const;
    for (const [headers, status] of callers) {
      const got = await server.inject({ ...read, headers });
      expect(got.statusCode).toBe(status);
      expect(got.body).not.toContain(SELLER_B);
      const started = await server.inject({ ...connect(b.company), headers });
      expect(started.statusCode).toBe(status);
    }
    // The same calls work for their own workspace, so the refusals are the tenancy check's.
    const own = await server.inject({ ...read, headers: session(B, userB) });
    expect(own.json()).toMatchObject({ selling_partner_id: SELLER_B });
    const mine = await server.inject({ ...connect(a.company), headers: session(A, userA) });
    expect(mine.statusCode).toBe(200);
    const cookie = String(mine.headers['set-cookie']).split(';')[0] ?? '';

    // The public pages: a state made in B, in A's browser; then one nobody made.
    const states = new OAuthStateRepository(main.db);
    const stateB = await tenancy.runWorkspace({ workspaceId: B }, (ctx) =>
      states.createForNew(
        ctx,
        { companyId: b.company, displayName: 'B shop', userId: userB },
        new Date(),
        25,
      ),
    );
    const madeUp = `${B}.${'x'.repeat(43)}`;
    const before = await snapshotB();
    const back = (state: string, headers: Record<string, string>) =>
      server.inject({
        method: 'GET',
        url: `/connect/amazon/callback?state=${state}&spapi_oauth_code=x&selling_partner_id=A1OTHERSELLER01`,
        headers,
      });
    for (const [state, headers] of [
      [stateB ?? '', {}],
      [stateB ?? '', { cookie }],
      [madeUp, { cookie: `__Host-ob_amazon=${madeUp}` }],
    ] as const) {
      const res = await back(state, headers);
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toContain('error=state_invalid');
    }
    expect(await snapshotB()).toBe(before);
    // B's state is still its own to use.
    const left = await tenancy.runWorkspace({ workspaceId: B }, (ctx) =>
      states.takeNew(ctx, stateB ?? '', new Date()),
    );
    expect(left?.userId).toBe(userB);
    await server.close();
  });

  // Last: it suspends and archives B through the console.
  it('[PLAT-3] no platform route returns tenant business data, even aimed at another workspace', async () => {
    const server = app();
    const outcomes = await walkPlatform({
      routes: contractRoutes,
      inject: async (req) => {
        const res = await server.inject({
          method: req.method as 'GET',
          url: req.url,
          headers: req.headers,
          ...(req.payload === undefined ? {} : { payload: req.payload as object }),
        });
        return { statusCode: res.statusCode, body: res.body };
      },
      platform: platformHeaders(admin),
      calls: {
        createWorkspace: { body: { name: 'Walker workspace' } },
        createCompany: {
          params: { workspaceId: B },
          body: { legal_name: 'Walker Ltd', trading_name: 'Walker', registered_address: address },
        },
        inviteFirstAdmin: { params: { workspaceId: B }, body: { email: 'walker@example.test' } },
        revokeFirstAdminInvites: { params: { workspaceId: B } },
        listPlatformNotifications: {},
        countUnreadPlatformNotifications: {},
        markPlatformNotificationRead: { params: { id: b.notification } },
        markAllPlatformNotificationsRead: {},
        listConsoleWorkspaces: {},
        getPlatformFlags: {},
        setPlatformFlags: { body: { public_signup: false } },
        getQueueOverview: {},
        listDeadLetters: {},
        redriveDeadLetter: { params: { type: 'orders.export', id: b.job } },
        listApiUsage: {},
        listCredentialExpiry: {},
        getPlatformHealth: {},
        getIncidentBanner: {},
        setIncidentBanner: { body: { message: 'Walker banner', severity: 'info' } },
        clearIncidentBanner: {},
        setWorkspaceModules: { params: { workspaceId: B }, body: { website_connector: true } },
        listAppSecrets: {},
        setAppSecret: {
          params: { name: 'ads.client_id', slot: 'next' },
          body: { value: 'walker-value' },
        },
        promoteAppSecret: { params: { name: 'ads.client_id' } },
        getEbaySigningKey: {},
        requestEbaySigningKey: {},
        getMaintenance: {},
        setMaintenance: { body: { maintenance: false } },
        getLiveApiUsage: {},
        // T-1503 (EBAY-11): the eBay termination is platform-wide, no workspace in its call.
        getEbayTermination: {},
        startEbayTermination: { body: { confirm: 'TERMINATE EBAY' } },
        getEbayTerminationCertificate: {},
        // M18 (AMZ-2, AMZ-10): counts and dates of the platform's own Amazon app.
        getAmazonApp: {},
        // T-2101 (PLAT-3): every row there is, B's among them.
        listPlatformAudit: {},
        suspendWorkspace: { params: { workspaceId: B } },
        reactivateWorkspace: { params: { workspaceId: B } },
        archiveWorkspace: { params: { workspaceId: B } },
      },
      // The calls meant to be refused (ADR-076); every other platform route must answer a 2xx.
      expected: {
        // T-1503: the walk starts the termination; it has not completed, so no certificate yet.
        getEbayTerminationCertificate: [409],
        // B already has an admin: an operator cannot make themselves a member of a live tenant.
        inviteFirstAdmin: [409],
        // For the same reason it cannot touch the invites of B's own admins (T-2203).
        revokeFirstAdminInvites: [409],
        // The id is B's own workspace notification, not a platform notice.
        markPlatformNotificationRead: [404],
        // The walk archives B before this route (contract order), and archive is final.
        setWorkspaceModules: [409],
      },
      // B's business data. Its workspace name and IDs may appear: the console lists workspaces,
      // and usage, expiry and dead-letter rows name accounts and jobs by ID (PLAT-2).
      businessMarkers: [
        `${MARKER} Ltd`,
        `${MARKER} ebay`,
        `${MARKER}-${userB}`,
        `${MARKER} reason`,
        `${MARKER}-export`,
        `${MARKER.toLowerCase()}@example.test`,
        `${userB}@example.test`,
        b.company,
        b.invite,
        b.review,
        b.erasure,
        b.file,
        userB,
      ],
    });
    expect(new Set(outcomes.map((o) => o.route))).toEqual(
      new Set(contractRoutes.filter((r) => r.auth === 'platform').map((r) => r.id)),
    );
    expect(outcomes.filter((o) => !o.ok)).toEqual([]);

    // Positive controls: the console did see B, as a name, ids and counts.
    const list = await server.inject({
      method: 'GET',
      url: '/api/platform/workspaces',
      headers: platformHeaders(admin),
    });
    const row = list
      .json<{ items: { id: string; counts: object; status: string }[] }>()
      .items.find((w) => w.id === B);
    expect(row).toMatchObject({
      status: 'archived',
      // B's eBay account, its website account (M11), its Evri account (M12), its Amazon one
      // (M18) and its Amazon Ads one (M19).
      counts: { users: 1, channel_accounts: 5, orders_per_day: null },
    });
    const usage = await server.inject({
      method: 'GET',
      url: '/api/platform/api-usage',
      headers: platformHeaders(admin),
    });
    expect(usage.json()).toEqual({
      items: [
        expect.objectContaining({ workspace_id: B, channel_account_id: b.account, calls: 12 }),
      ],
    });
    const dead = await server.inject({
      method: 'GET',
      url: '/api/platform/jobs/dead-letters',
      headers: platformHeaders(admin),
    });
    const deadItems = dead.json<{ items: Record<string, unknown>[] }>().items;
    expect(deadItems).toHaveLength(1);
    expect(deadItems[0]).toMatchObject({
      id: b.job,
      type: 'orders.export',
      workspace_id: B,
      attempt: 0,
      error_code: null,
    });
    expect(Object.keys(deadItems[0] ?? {}).sort()).toEqual(
      ['attempt', 'dead_lettered_at', 'error_code', 'id', 'type', 'workspace_id'].sort(),
    );
    await server.close();
  });
});
