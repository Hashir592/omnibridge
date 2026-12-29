import {
  AMAZON_MESSAGES_ADDRESS,
  Notifier,
  providerModeFrom,
  readSecretFile,
  requireEnv,
  type TenantContext,
} from '@omnibridge/core';
import { loadKeyring, Secret } from '@omnibridge/crypto';
import {
  AccessReviewRepository,
  AccountCredentials,
  AdsAccountRepository,
  AdsChangeRepository,
  AdsDraftRepository,
  AdsReportSlot,
  AdsRuleEngine,
  AdsWarehouse,
  AmazonAccountRepository,
  AmazonHealthRepository,
  AmazonInboxRepository,
  AmazonReviewRepository,
  AmazonAppCount,
  AmazonBucketRepository,
  EbayBudgetRepository,
  EbaySigningKeyStore,
  EbayFeedbackRepository,
  EbayInboxRepository,
  EbayStandardsRepository,
  EbayRateLimitRepository,
  EbayShopRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ChannelFinanceRepository,
  EbayRevisionGuard,
  EbayTerminationWatch,
  OutboundWriteRepository,
  AppSecretStore,
  ConnectionRepository,
  CredentialRepository,
  PlatformKeys,
  SyncCursorRepository,
  DeletionLog,
  AuditLog,
  AuthStore,
  createMainDb,
  ErasureRequestRepository,
  FileRepository,
  ForecastRepository,
  FinanceFigureRepository,
  FinanceRepository,
  InviteRepository,
  JobLeaseRepository,
  JobRecordRepository,
  mainDbConfig,
  MembershipRepository,
  NotificationRepository,
  PayrollRepository,
  PlatformHousekeeping,
  ReminderRepository,
  PlatformSecuritySignals,
  RecurringRepository,
  TransferRepository,
  SecuritySignals,
  SignupMails,
  Tenancy,
  UserRepository,
  WorkspaceDataKeys,
  WorkspaceRepository,
  CatalogueRepository,
  OrderIngest,
  OrderReads,
  ShippingRepository,
  StockEngine,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { Mailer } from '@omnibridge/mail';
import { EncryptedLocalFileStore, FileKeyStore } from '@omnibridge/files';
import { AmazonGovernor } from '@omnibridge/governor-amazon';
import { EbayGovernor } from '@omnibridge/governor-ebay';
import { createAdsAdapter } from '@omnibridge/provider-ads';
import { amazonOrderStream, createAmazonAdapter } from '@omnibridge/provider-amazon';
import { createEbayAdapter, ebayOrderStream } from '@omnibridge/provider-ebay';
import { createEvriAdapter } from '@omnibridge/provider-evri';
import { createWebsiteAdapter, websiteOrderStream } from '@omnibridge/provider-website';
import { mailboxServer, openMailbox, sendingServer } from '@omnibridge/provider-zoho-mail';
import { AccessTokenCache, ProviderHttp } from '@omnibridge/provider-kit';
import { withCarrierSlot } from '@omnibridge/provider-kit/carrier';
import {
  emailOnRaise,
  JOBS,
  JobQueue,
  OutboundQueue,
  shippingDispatchPorts,
  PermanentJobError,
  queueMetrics,
} from '@omnibridge/queue';
import { VaultClient } from '@omnibridge/vault-client';
import { amazonFirstCallHandler, amazonKeepaliveHandler, gateAmazonAccounts } from './amazon.ts';
import { auditRetentionHandler } from './audit-retention.ts';
import { financeReadHandler, makeEbaySigningKey, watchEbaySigningKey } from './channel-finance.ts';
import {
  listingMappedHandler,
  listingsDiscoverAccountsHandler,
  listingsDiscoverHandler,
  sweepListingsDiscover,
} from './catalogue.ts';
import { lockNoticeHandler, passwordResetHandler } from './auth-mail.ts';
import { feedbackClearedHandler, piiDeleteHandler, piiExpiryHandler } from './deletion.ts';
import { jobsRetentionHandler } from './housekeeping.ts';
import {
  notifyRetentionHandler,
  sendPlatformDigest,
  workspaceCloseHandler,
  workspaceEndAccountsHandler,
} from './platform-console.ts';
import { notifyEmailHandler, sweepPlatformEmails } from './notify-mail.ts';
import {
  scanPlatformSecurity,
  securityScanHandler,
  securityThresholdsFromEnv,
} from './security.ts';
import { forecastDailyHandler } from './forecast.ts';
import { accessReviewHandler, inviteHandler } from './users-jobs.ts';
import { workerHandlerDbConfig } from './db.ts';
import { registerHandlers } from './handlers.ts';
import { createWorkerBoss, startHeartbeat } from './heartbeat.ts';
import { startMetricsServer } from './metrics-server.ts';
import { startPlatformJobs } from './platform-jobs.ts';
import { scanFileHandler } from './scan.ts';
import { sendSignupLinks } from './signup-mails.ts';
import { syncPollHandler } from './sync.ts';
import {
  orderIngestPorts,
  orderIngestStream,
  ordersOrphanSweepHandler,
  ordersGroupRecomputeHandler,
  ordersPiiExpiryHandler,
  ordersSyncAccountsHandler,
  websiteChannelOrder,
} from './orders.ts';
import { financeDailyHandler, financeRetentionHandler, sweepFinanceDaily } from './finance.ts';
import { createProviderGovernor } from './governor.ts';
import { labelsCreateHandler, labelsDiscardHandler, labelsFetchHandler } from './labels.ts';
import { remindersDueHandler, sweepReminders } from './reminders.ts';
import { shippingWatchHandler, sweepShippingWatch } from './shipping.ts';
import { watchAmazonApp } from './amazon-app.ts';
import { readAmazonMailbox } from './amazon-mail.ts';
import {
  amazonMessageTestHandler,
  amazonReplyOperations,
  amazonReplySettled,
} from './amazon-replies.ts';
import { amazonReportHandler } from './amazon-reports.ts';
import { amazonReviewHandler } from './amazon-reviews.ts';
import {
  adsProfilesHandler,
  adsReportHandler,
  adsReportsPerDay,
  adsStructureHandler,
  sendNextAdsReport,
} from './ads.ts';
import { adsEditOperations } from './ads-edits.ts';
import {
  adsRuleCareHandler,
  adsRuleDryHandler,
  adsRuleRunHandler,
  sweepAdsRules,
} from './ads-rules.ts';
import { adsWatchHandler, sweepAdsWatch } from './ads-watch.ts';
import { amazonWatchHandler, sweepAmazonWatch } from './amazon-watch.ts';
import { sweepTokenWatch, tokenWatchHandler } from './connections.ts';
import {
  ebayAccountPurgeHandler,
  ebayTerminateHandler,
  watchEbayTermination,
} from './ebay-termination.ts';
import {
  ebayMessageOperations,
  ebayMessagesHandler,
  ebayMessagesKeepHandler,
  ebaySettled,
} from './ebay-messages.ts';
import {
  ebayFeedbackHandler,
  ebayFeedbackOperations,
  ebayStandardsHandler,
} from './ebay-service.ts';
import {
  ebayFirstCallHandler,
  gateEbayAccounts,
  provenEbayCredentials,
} from './ebay-first-call.ts';
import { ebayHourlyHandler, sweepEbayHourly } from './ebay-hourly.ts';
import {
  outboundOperations,
  outboundRecoverHandler,
  outboundSendHandler,
  sweepOutboundRecover,
} from './outbound.ts';

const version = process.env.APP_VERSION ?? '0.0.0-dev';
const log = createLogger({ service: 'worker', version });
// Fail at boot, not at first use, if the secrets master key is missing or malformed (SEC-6).
const secretsKeyring = loadKeyring('secrets');
log.info(
  { event: 'keyring.loaded', kekVersion: secretsKeyring.activeVersion },
  'secrets KEK loaded',
);

const boss = createWorkerBoss({
  host: requireEnv('DB_MAIN_HOST'),
  port: Number(process.env.DB_MAIN_PORT ?? '5432'),
  database: requireEnv('DB_MAIN_NAME'),
  user: requireEnv('DB_MAIN_USER'),
  password: readSecretFile('DB_MAIN_PASSWORD'),
  application_name: 'omnibridge-worker',
});
boss.on('error', (err) => {
  log.error({ err, event: 'queue.error' }, 'pg-boss error');
});

const concurrency = Number(process.env.WORKER_CONCURRENCY ?? '8');
const onDbError = (err: Error) => {
  // An idle-in-transaction timeout ends the session; the stuck job's next query then fails.
  log.warn({ event: 'db.connection_error', err }, 'db-main connection error');
};
// Job handlers: one tenant transaction each, under the transaction timeouts.
const handlerDb = createMainDb(workerHandlerDbConfig(concurrency), onDbError);
// Job records and lease slots: short transactions of their own, on a pool the handlers never
// fill, so progress and leases always commit while jobs run (PS-017).
const bookkeepingDb = createMainDb(mainDbConfig('omnibridge-worker-bookkeeping', 2), onDbError);
const queue = new JobQueue({
  boss,
  records: new JobRecordRepository(bookkeepingDb.db),
  limiter: new JobLeaseRepository(bookkeepingDb.db),
  tenancy: new Tenancy(handlerDb.db),
  globalConcurrency: concurrency,
  logger: log,
});

await boss.start();
await startHeartbeat({
  boss,
  log,
  healthFile: process.env.WORKER_HEALTH_FILE ?? '/tmp/worker-heartbeat',
});
const filesDir = requireEnv('FILES_DIR');
const files = new EncryptedLocalFileStore({
  root: filesDir,
  keys: new FileKeyStore(filesDir, secretsKeyring),
  metadata: new FileRepository(handlerDb.db),
});
// Auth mail (T-0203): web enqueues, the worker sends (ADR-050). Plain SMTP is allowed only when
// SMTP_ALLOW_PLAIN is set, for Mailpit on the dev network.
const mailer = new Mailer({
  host: requireEnv('SMTP_HOST'),
  port: Number(process.env.SMTP_PORT ?? '587'),
  secure: process.env.SMTP_SECURE === '1',
  ...(process.env.SMTP_USER ? { user: process.env.SMTP_USER } : {}),
  ...(process.env.SMTP_PASSWORD_FILE ? { password: readSecretFile('SMTP_PASSWORD') } : {}),
  allowPlain: process.env.SMTP_ALLOW_PLAIN === '1',
});
const users = new UserRepository(handlerDb.db);
const appOrigin = requireEnv('APP_ORIGIN');
// Notification emails (T-0502): one job per recipient, plus the minute sweep of platform notices.
const notifications = new NotificationRepository(handlerDb.db);
// Raising in a job emails its recipients through the same transaction (T-0502).
const notifier = new Notifier({
  store: notifications,
  onRaised: emailOnRaise({ queue, recipients: notifications }),
});
const reminders = new ReminderRepository(handlerDb.db);
const financeRepo = new FinanceRepository(handlerDb.db, {
  dataKeys: new WorkspaceDataKeys(secretsKeyring),
});
// SEC-12 thresholds, read once at boot (a bad value stops the worker).
const securityThresholds = securityThresholdsFromEnv(process.env);
// DEL-1: the deletion jobs reach pii-vault with the deletion token, the only one that may delete.
const deletionDeps = {
  vault: new VaultClient({
    baseUrl: requireEnv('PII_VAULT_URL'),
    token: readSecretFile('VAULT_DELETION_TOKEN'),
    timeoutMs: 60_000,
  }),
  log: new DeletionLog(handlerDb.db),
  erasures: new ErasureRequestRepository(handlerDb.db),
  notifier,
  // ADR-086 (3): an erased buyer leaves its same-buyer group at once, with F-M10-end-08's key.
  regroup: (ctx: TenantContext, input: { channelAccountId: string }) =>
    orderIngestPorts(queue, { notifier, logger: log }).regroup(ctx, input),
  logger: log,
};
// The platform console's jobs (T-0504): workspace closure, notification retention, the digest.
const housekeeping = new PlatformHousekeeping(handlerDb.db);
// Providers (T-0701): every call goes through the one HTTP client and its egress allowlist
// (invariant 17). PROVIDER_MODE is mock unless set; mock mode reaches provider-mocks only.
const providerMode = providerModeFrom(process.env.PROVIDER_MODE);
const providerHttp = new ProviderHttp({
  mode: providerMode,
  ...(process.env.PROVIDER_MOCKS_URL ? { mocksUrl: process.env.PROVIDER_MOCKS_URL } : {}),
});
const connections = new ConnectionRepository(handlerDb.db, { environment: providerMode });
const platformKeys = new PlatformKeys(new AuthStore(handlerDb.db), secretsKeyring);
const appSecrets = new AppSecretStore(handlerDb.db, platformKeys);
const appSecret = async (name: Parameters<AppSecretStore['get']>[0]) => {
  const value = await appSecrets.get(name);
  if (value === undefined) throw new PermanentJobError('provider.not_configured');
  return value;
};
// The rate governors (T-0702): the Amazon bucket and eBay budget, each its own package (RL-3),
// and the carrier and website cap of 4 per account on the PostgreSQL semaphore (RL-4).
const ebayGovernor = new EbayGovernor(new EbayBudgetRepository(handlerDb.db));
const providerGovernor = createProviderGovernor({
  amazon: new AmazonGovernor(new AmazonBucketRepository(handlerDb.db)),
  ebay: ebayGovernor,
  limiter: new JobLeaseRepository(handlerDb.db),
  notifier,
});
const ebayAdapter = async () =>
  createEbayAdapter({
    http: providerHttp,
    clientId: await appSecret('ebay.client_id'),
    clientSecret: await appSecret('ebay.client_secret'),
  });
// T-1801: Amazon's LWA app, read when a job needs it. An adapter is made per job: a listings scan
// keeps its report download open on it for that run only.
const amazonAdapter = async () =>
  createAmazonAdapter({
    http: providerHttp,
    clientId: await appSecret('amazon.lwa_client_id'),
    clientSecret: await appSecret('amazon.lwa_client_secret'),
  });
const amazonAccounts = new AmazonAccountRepository(handlerDb.db, { environment: providerMode });
// T-1901: Amazon Ads. ADS-4: the reports a day Amazon allows the platform, for all sellers together.
const adsAdapter = async () =>
  createAdsAdapter({
    http: providerHttp,
    clientId: await appSecret('ads.client_id'),
    clientSecret: await appSecret('ads.client_secret'),
  });
const adsAccounts = new AdsAccountRepository(handlerDb.db);
const adsWarehouse = new AdsWarehouse(handlerDb.db);
const adsSlot = new AdsReportSlot(handlerDb.db, {
  perDay: adsReportsPerDay(process.env.ADS_REPORTS_PER_DAY),
});
const accountCredentials = new AccountCredentials(
  handlerDb.db,
  new CredentialRepository({ keyring: secretsKeyring, logger: log, environment: providerMode }),
);
const ebayShops = new EbayShopRepository(handlerDb.db, { environment: providerMode });
const syncPorts = {
  governor: providerGovernor,
  tenancy: new Tenancy(handlerDb.db),
  // AMZ-6, ADR-123: an Amazon or eBay account is read only once its first call has confirmed it.
  accounts: gateAmazonAccounts(gateEbayAccounts(connections), amazonAccounts),
  credentials: provenEbayCredentials(accountCredentials, ebayShops),
  cursors: new SyncCursorRepository(handlerDb.db),
  health: connections,
  notifier,
  tokens: new AccessTokenCache(),
};
// Every automated provider write goes through one send path (T-0702, invariant 20).
const outboundWrites = new OutboundWriteRepository(handlerDb.db);
const outbound = new OutboundQueue({ queue, writes: outboundWrites });
// T-1902, T-1903: the edits at Amazon Ads; a rule queues its own in its run's transaction.
const adsChanges = new AdsChangeRepository(handlerDb.db, {
  enqueue: (ctx, write) => outbound.enqueue(ctx, write),
});
const adsRules = new AdsRuleEngine(handlerDb.db, { changes: adsChanges });
// The stock engine (T-0901): movements, targets and pushes through the outbound path above. CAT-6
// back-fill reads the order lines stored while a listing was unmapped (M10).
const stockEngine: StockEngine = new StockEngine(handlerDb.db, {
  pushes: outbound,
  notifier,
  demand: {
    lockOrders: (ctx, listingId) => orderIngest.lockOrders(ctx, listingId),
    openLines: (ctx, listingId) => orderIngest.openLines(ctx, listingId),
    markOversold: (ctx, orderLineId) => orderIngest.markOversold(ctx, orderLineId),
  },
});
// M10 order ingest: vault first (the worker's token), then db-main in the sync transaction.
const workerVault = new VaultClient({
  baseUrl: requireEnv('PII_VAULT_URL'),
  token: readSecretFile('VAULT_TOKEN'),
});
// T-1803 (CS-6): the one mailbox of Amazon's buyer messages. Without its password, or with the word
// none for it, there is no mailbox yet; the mock takes any.
const amazonInbox = new AmazonInboxRepository(handlerDb.db);
const mailPassword = process.env.AMAZON_MAIL_PASSWORD_FILE
  ? readSecretFile('AMAZON_MAIL_PASSWORD')
  : providerMode === 'mock'
    ? 'mock'
    : 'none';
const amazonMailPassword = mailPassword === 'none' ? undefined : new Secret(mailPassword);
/** The same mailbox, sending: a reply to its buyer's address at Amazon, or our own test email. */
const amazonOutgoing =
  amazonMailPassword === undefined
    ? undefined
    : {
        server: sendingServer({ mode: providerMode, mocksUrl: process.env.PROVIDER_MOCKS_URL }),
        password: amazonMailPassword,
      };
const catalogueRepo = new CatalogueRepository(handlerDb.db);
const orderIngest: OrderIngest = new OrderIngest(handlerDb.db, {
  catalogue: catalogueRepo,
  stock: stockEngine,
  ports: orderIngestPorts(queue, { notifier, logger: log }),
});
const orderStream = orderIngestStream({
  tenancy: syncPorts.tenancy,
  ingest: orderIngest,
  vault: workerVault,
  logger: log,
});
const websiteAdapter = () =>
  Promise.resolve(
    createWebsiteAdapter({ http: providerHttp, toChannelOrder: websiteChannelOrder }),
  );
// M12 (T-1202): a bought label dispatches its orders and queues their tracking pushes, held for
// the workspace's window, in the label job's transaction.
const shipping = new ShippingRepository(handlerDb.db, {
  dispatch: shippingDispatchPorts({ stock: stockEngine, outbound, queue, notifier }),
});
// M12 labels (T-1201): one slot of the carrier's 4 around each call (RL-4); a full cap waits.
const carrierSlots = new JobLeaseRepository(handlerDb.db);
const labelDeps = {
  tenancy: syncPorts.tenancy,
  shipping,
  logger: log,
  credentials: syncPorts.credentials,
  connections,
  notifier,
  vault: workerVault,
  evri: () => Promise.resolve(createEvriAdapter({ http: providerHttp })),
  gate: (ctx: TenantContext, carrierAccountId: string) =>
    outboundWrites.gate(ctx, carrierAccountId),
  slot: <T>(workspaceId: string, carrierAccountId: string, fn: () => Promise<T>) =>
    withCarrierSlot(carrierSlots, { workspaceId, companyIds: [] }, carrierAccountId, fn, {
      provider: 'evri',
    }),
};
// T-1502: the eBay inbox. A reply that was sent keeps the conversation's text 30 days more (CS-2).
const ebayInbox = new EbayInboxRepository(handlerDb.db);
const ebayFeedback = new EbayFeedbackRepository(handlerDb.db);
const amazonSettled = amazonReplySettled({ inbox: amazonInbox, queue });
const ebayReplySettled = ebaySettled({ inbox: ebayInbox, feedback: ebayFeedback, queue });
await registerHandlers(queue, {
  'files.scan': scanFileHandler({
    files,
    clamd: { host: requireEnv('CLAMD_HOST'), port: Number(process.env.CLAMD_PORT ?? '3310') },
    logger: log,
  }),
  'audit.retention': auditRetentionHandler(new AuditLog(handlerDb.db), log),
  'auth.lock_notice': lockNoticeHandler({
    users,
    members: new MembershipRepository(handlerDb.db),
    mailer,
    logger: log,
  }),
  'auth.password_reset': passwordResetHandler({
    store: new AuthStore(handlerDb.db),
    users,
    mailer,
    appOrigin,
    logger: log,
  }),
  'auth.invite': inviteHandler({
    invites: new InviteRepository(handlerDb.db),
    users,
    workspaces: new WorkspaceRepository(handlerDb.db),
    mailer,
    appOrigin,
    logger: log,
  }),
  'users.access_review': accessReviewHandler({
    reviews: new AccessReviewRepository(handlerDb.db),
    notifier,
    logger: log,
  }),
  'forecast.daily': forecastDailyHandler({
    forecast: new ForecastRepository(handlerDb.db),
    notifications,
    notifier,
  }),
  'jobs.retention': jobsRetentionHandler({
    records: new JobRecordRepository(handlerDb.db),
    logger: log,
  }),
  'pii.delete': piiDeleteHandler(deletionDeps),
  'pii.expiry': piiExpiryHandler(deletionDeps),
  'feedback.cleared': feedbackClearedHandler(deletionDeps),
  // SEC-12: the vault's read counts and canary reads come through the worker's own token.
  'security.scan': securityScanHandler({
    vault: workerVault,
    signals: new SecuritySignals(handlerDb.db),
    notifications,
    notifier,
    thresholds: securityThresholds,
    logger: log,
  }),
  'notify.retention': notifyRetentionHandler({ housekeeping, logger: log }),
  'workspace.close': workspaceCloseHandler({ queue, housekeeping, logger: log }),
  // PLAT-2, DEL-1, AD-5: a closed workspace's rules stop, and its connections end as Disconnect's.
  'workspace.end_accounts': workspaceEndAccountsHandler({
    workspaces: new WorkspaceRepository(handlerDb.db),
    rules: adsRules,
    accounts: new ChannelAccountRepository(handlerDb.db),
    credentials: accountCredentials,
    listings: catalogueRepo,
    stock: stockEngine,
    amazon: amazonAccounts,
    ads: adsAccounts,
    audit: new AuditLog(handlerDb.db),
    queue,
    logger: log,
  }),
  'sync.poll': syncPollHandler({
    ports: syncPorts,
    streams: {
      'ebay.orders': async () => ebayOrderStream(await ebayAdapter(), orderStream),
      'amazon.orders': async () => amazonOrderStream(await amazonAdapter(), orderStream),
      'website.orders': async () => websiteOrderStream(await websiteAdapter(), orderStream),
    },
    logger: log,
  }),
  'outbound.send': outboundSendHandler({
    ports: {
      ...syncPorts,
      writes: outboundWrites,
      dispatch: (ctx, write, seq, startAfter) => outbound.dispatch(ctx, write, seq, startAfter),
      // EBAY-9: each eBay listing's revisions, counted before its stock write is sent.
      revisions: new EbayRevisionGuard(handlerDb.db, { notifier }),
    },
    operations: {
      // T-1502 (CS-1): replies to buyers, and read or archived.
      ...ebayMessageOperations({
        adapter: ebayAdapter,
        vault: workerVault,
        inbox: ebayInbox,
        tenancy: syncPorts.tenancy,
      }),
      // T-1502 (CS-3): the public reply to a feedback.
      ...ebayFeedbackOperations({
        adapter: ebayAdapter,
        feedback: ebayFeedback,
        tenancy: syncPorts.tenancy,
      }),
      // T-1803 (CS-6): the replies to Amazon buyers, by email.
      ...amazonReplyOperations({
        adapter: amazonAdapter,
        mail: amazonOutgoing,
        vault: workerVault,
        inbox: amazonInbox,
        tenancy: syncPorts.tenancy,
        logger: log,
      }),
      // T-1902 (AD-2): edits at Amazon Ads, and new campaigns.
      ...adsEditOperations({
        adapter: adsAdapter,
        changes: adsChanges,
        drafts: new AdsDraftRepository(handlerDb.db, { changes: adsChanges }),
        inWorkspace: (workspaceId, fn) => syncPorts.tenancy.runWorkspace({ workspaceId }, fn),
        gate: (ctx, channelAccountId) => outboundWrites.gate(ctx, channelAccountId),
      }),
      ...outboundOperations({
        ebay: ebayAdapter,
        website: websiteAdapter,
        // T-1801 (ADR-104 4): the seller the account authorised, read when its write is sent.
        amazon: {
          adapter: amazonAdapter,
          sellerId: async (workspaceId, accountId) =>
            (
              await syncPorts.tenancy.runWorkspace({ workspaceId }, (ctx) =>
                amazonAccounts.get(ctx, accountId, new Date()),
              )
            )?.sellingPartnerId ?? undefined,
        },
      }),
    },
    // INV-8: a settled stock write records what was sent, or sets Sync failed. TRK-2: a tracking
    // push the channel took resolves its order's 4-hour alert.
    settled: async (ctx, writeId) => {
      await stockEngine.recordPushResult(ctx, writeId);
      await shipping.trackingSettled(ctx, writeId);
      await ebayReplySettled(ctx, writeId);
      await amazonSettled(ctx, writeId);
      await adsChanges.writeFailed(ctx, writeId);
    },
    logger: log,
  }),
  // T-1801 (AMZ-6, AMZ-7): the first call after an Amazon seller authorises. Its own ports are not
  // gated: this job is what opens the gate.
  'amazon.first_call': amazonFirstCallHandler({
    ports: { ...syncPorts, accounts: connections },
    amazon: amazonAccounts,
    credentials: accountCredentials,
    adapter: amazonAdapter,
    queue,
    logger: log,
  }),
  // T-2107 (ADR-123): the first call after an eBay sign-in, with ports that are not gated either.
  'ebay.first_call': ebayFirstCallHandler({
    ports: { ...syncPorts, accounts: connections, credentials: accountCredentials },
    shops: ebayShops,
    credentials: accountCredentials,
    adapter: ebayAdapter,
    queue,
    logger: log,
  }),
  // T-1801 (AMZ-11): one call a week for an Amazon account that made none, through the gate.
  'amazon.keepalive': amazonKeepaliveHandler({
    ports: syncPorts,
    adapter: amazonAdapter,
    logger: log,
  }),
  // T-1802 (HLT-1, CS-4, ORD-7): the daily health, feedback and returns reports, through the gate.
  'amazon.report': amazonReportHandler({
    ports: syncPorts,
    adapter: amazonAdapter,
    health: new AmazonHealthRepository(handlerDb.db),
    notifier,
    logger: log,
  }),
  // T-1502 (CS-1, CS-2): each eBay account's messages every 15 minutes, and how long they stay.
  'ebay.messages': ebayMessagesHandler({
    ports: syncPorts,
    adapter: ebayAdapter,
    inbox: ebayInbox,
    vault: workerVault,
    notifier,
    queue,
    logger: log,
  }),
  'ebay.messages_keep': ebayMessagesKeepHandler({
    tenancy: syncPorts.tenancy,
    inbox: ebayInbox,
    vault: workerVault,
  }),
  // T-1803 (CS-6): the same for Amazon's conversations.
  'amazon.messages_keep': ebayMessagesKeepHandler({
    tenancy: syncPorts.tenancy,
    inbox: amazonInbox,
    vault: workerVault,
  }),
  'amazon.message_test': amazonMessageTestHandler({
    tenancy: syncPorts.tenancy,
    mail: amazonOutgoing,
    inbox: amazonInbox,
    logger: log,
  }),
  // T-1502 (CS-3, HLT-2, HLT-4): each eBay account's feedback every 2 hours, and its seller
  // standards once a day.
  'ebay.feedback': ebayFeedbackHandler({
    ports: syncPorts,
    adapter: ebayAdapter,
    feedback: ebayFeedback,
    vault: workerVault,
    notifier,
    logger: log,
  }),
  'ebay.standards': ebayStandardsHandler({
    ports: syncPorts,
    adapter: ebayAdapter,
    standards: new EbayStandardsRepository(handlerDb.db),
    notifier,
    logger: log,
  }),
  // T-1701 (FEE-1, FEE-4): each Amazon and eBay account's fees and payouts, every 6 hours.
  'finance.read': financeReadHandler({
    ports: syncPorts,
    amazon: amazonAdapter,
    ebay: ebayAdapter,
    signingKey: () => appSecrets.get('ebay.signing_key'),
    finance: new ChannelFinanceRepository(handlerDb.db),
    notifier,
    logger: log,
  }),
  // T-1802 (CS-5): the daily review requests, through the gate and the two switches.
  'amazon.review_requests': amazonReviewHandler({
    ports: syncPorts,
    adapter: amazonAdapter,
    reviews: new AmazonReviewRepository(handlerDb.db),
    gate: (ctx, channelAccountId) => outboundWrites.gate(ctx, channelAccountId),
    logger: log,
  }),
  // T-1801 (AMZ-12, AMZ-13, AT-11): the revoked and disconnected Amazon accounts' 10 days.
  'amazon.watch': amazonWatchHandler({
    amazon: amazonAccounts,
    accounts: new ChannelAccountRepository(handlerDb.db),
    listings: catalogueRepo,
    stock: stockEngine,
    audit: new AuditLog(handlerDb.db),
    notifier,
    queue,
    logger: log,
  }),
  // T-1901 (ADS-2 to ADS-4, AD-5): the profiles, the campaigns, the one report, and the 10 days.
  'ads.profiles': adsProfilesHandler({
    ports: syncPorts,
    adapter: adsAdapter,
    ads: adsAccounts,
    logger: log,
  }),
  'ads.structure': adsStructureHandler({
    ports: syncPorts,
    adapter: adsAdapter,
    ads: adsAccounts,
    warehouse: adsWarehouse,
    logger: log,
  }),
  'ads.report': adsReportHandler({
    ports: syncPorts,
    adapter: adsAdapter,
    slot: adsSlot,
    warehouse: adsWarehouse,
    notifier,
    logger: log,
  }),
  'ads.watch': adsWatchHandler({
    ads: adsAccounts,
    accounts: new ChannelAccountRepository(handlerDb.db),
    audit: new AuditLog(handlerDb.db),
    notifier,
    queue,
    logger: log,
  }),
  // T-1903 (AD-3): the runs of the advertising rules, their dry runs, and what they left open.
  'ads.rule_run': adsRuleRunHandler({ rules: adsRules, notifier }),
  'ads.rule_dry': adsRuleDryHandler({ rules: adsRules }),
  'ads.rule_care': adsRuleCareHandler({ rules: adsRules, notifier }),
  'ads.rules_retention': async (job) => ({ deleted: await adsRules.dropOldRuns(job.ctx) }),
  'outbound.recover': outboundRecoverHandler({
    outbound,
    maintenance: (ctx) => connections.maintenance(ctx),
  }),
  // The catalogue (T-0801): CAT-6 listeners (M09 and M10 add theirs) and CAT-5 discovery.
  'catalogue.listing_mapped': listingMappedHandler({
    // M09: back-fill the movements and push the target; reset a remapped listing (C7.3).
    listeners: [
      { name: 'stock', onMapped: (ctx, change) => stockEngine.onListingMapped(ctx, change) },
      // M10 (FA-11): provisional order lines take their write-once snapshots, once.
      {
        name: 'orders',
        onMapped: async (ctx, change) => {
          if (change.masterSkuId !== null) await orderIngest.fillSnapshots(ctx, change.listingId);
        },
      },
    ],
  }),
  'listings.discover': listingsDiscoverHandler({
    ports: syncPorts,
    adapters: { ebay: ebayAdapter, amazon: amazonAdapter },
    catalogue: catalogueRepo,
    queue,
    // C7.3 and INV-7: ended listings lose their manual settings; the nightly scan reconciles.
    ended: { onEnded: (ctx, ids) => stockEngine.onListingsEnded(ctx, ids) },
    lateMapped: (ctx, accountId) => orderIngest.reportLateMapped(ctx, accountId),
    reconcile: async (workspaceId, accountId, startedAt) => {
      await stockEngine.reconcile(
        (fn) => syncPorts.tenancy.runWorkspace({ workspaceId }, fn),
        accountId,
        startedAt,
      );
    },
    logger: log,
  }),
  'stock.retention': async (job) => ({ deleted: await stockEngine.purgeExpired(job.ctx) }),
  'files.unlisted': async (job) => ({ deleted: await files.purgeUnlisted(job.ctx) }),
  'listings.discover_accounts': listingsDiscoverAccountsHandler({ connections, queue }),
  // M10: order polls every 5 minutes, expiry after dispatch or delivery, the nightly orphan sweep.
  'orders.sync_accounts': ordersSyncAccountsHandler({ connections, queue }),
  'orders.pii_expiry': ordersPiiExpiryHandler({
    tenancy: syncPorts.tenancy,
    ingest: orderIngest,
    vault: workerVault,
  }),
  'orders.group_recompute': ordersGroupRecomputeHandler({
    tenancy: syncPorts.tenancy,
    reads: new OrderReads(handlerDb.db),
    vault: workerVault,
    notifier,
  }),
  'orders.orphan_sweep': ordersOrphanSweepHandler({
    tenancy: syncPorts.tenancy,
    ingest: orderIngest,
    vault: workerVault,
    logger: log,
  }),
  'labels.create': labelsCreateHandler(labelDeps),
  'shipping.watch': shippingWatchHandler({ shipping }),
  'connections.token_watch': tokenWatchHandler({ connections, notifier }),
  // T-1601: recurring entries and bill reminders (REC-2, EXP-5), then the 6-year purges (EXP-6,
  // PAY-6).
  'finance.daily': financeDailyHandler({
    finance: financeRepo,
    recurring: new RecurringRepository(handlerDb.db),
    notifier,
    recharges: {
      figures: new FinanceFigureRepository(handlerDb.db),
      companies: new CompanyRepository(handlerDb.db),
      // A suggestion has no record yet: that is made when an admin confirms it, by the web app.
      transfers: new TransferRepository(handlerDb.db, {
        render: () => Promise.reject(new Error('The worker makes no transfer record')),
      }),
    },
  }),
  'finance.retention': financeRetentionHandler({
    finance: financeRepo,
    payroll: new PayrollRepository(handlerDb.db),
    files,
    notifier,
    audit: new AuditLog(handlerDb.db),
  }),
  // T-1503, T-1805 (EBAY-11, DEL-1 6): every eBay account archived, and an hour later its data gone.
  'ebay.terminate': ebayTerminateHandler({
    accounts: new ChannelAccountRepository(handlerDb.db),
    listings: catalogueRepo,
    stock: stockEngine,
    audit: new AuditLog(handlerDb.db),
    queue,
  }),
  'ebay.account_purge': ebayAccountPurgeHandler({
    accounts: new ChannelAccountRepository(handlerDb.db),
    queue,
  }),
  'ebay.hourly': ebayHourlyHandler({
    ports: syncPorts,
    connections,
    limits: new EbayRateLimitRepository(handlerDb.db),
    orders: orderIngest,
    adapter: ebayAdapter,
    logger: log,
  }),
  'labels.fetch': labelsFetchHandler(labelDeps),
  'labels.discard': labelsDiscardHandler(labelDeps),
  'reminders.due': remindersDueHandler({ reminders, notifier }),
  'notify.email': notifyEmailHandler({
    tenancy: new Tenancy(handlerDb.db),
    notifications,
    mailer,
    appOrigin,
    logger: log,
  }),
});
// The scheduled fan-out, the worker's only use of ob_platform (invariant 2).
const closePlatformJobs = await startPlatformJobs({
  boss,
  queue,
  auth: new AuthStore(bookkeepingDb.db),
  logger: log,
  onDbError,
  sendPlatformEmails: () => sweepPlatformEmails({ notifications, mailer, appOrigin, logger: log }),
  // T-0205 (TEN-8): the sign-up links, every minute.
  sendSignupLinks: () =>
    sendSignupLinks({
      signups: new SignupMails(bookkeepingDb.db),
      mailer,
      appOrigin,
      logger: log,
    }),
  notices: new PlatformHousekeeping(bookkeepingDb.db),
  sendDigest: () =>
    sendPlatformDigest({
      housekeeping: new PlatformHousekeeping(bookkeepingDb.db),
      mailer,
      appOrigin,
      logger: log,
    }),
  // T-0702: the outbound safety net, every ten minutes.
  recoverOutbound: (directory) => sweepOutboundRecover({ directory, queue }),
  // T-1202: the tracking alert and the 30-day warning, every ten minutes.
  watchShipping: (directory) => sweepShippingWatch({ directory, queue }),
  // T-1501: the 30-day refresh-token warning (EBAY-5), daily.
  watchTokens: (directory) => sweepTokenWatch({ directory, queue }),
  // T-1601: recurring entries, bill reminders and the 6-year purges, daily.
  runFinance: (directory) => sweepFinanceDaily({ directory, queue }),
  // T-1401: reminders that are due, every minute (TOOL-1).
  tellReminders: (directory) =>
    sweepReminders({ directory, tenancy: new Tenancy(bookkeepingDb.db), reminders, queue }),
  // T-1501: eBay's own limits, hourly (EBAY-8); a revoked token shows within the hour (EBAY-5).
  runEbayHourly: (directory) => sweepEbayHourly({ directory, queue }),
  // T-1801: the Amazon accounts' revocation and deletion clocks, hourly (AMZ-12, AMZ-13).
  watchAmazon: (directory) => sweepAmazonWatch({ directory, queue }),
  watchAds: (directory) => sweepAdsWatch({ directory, queue }),
  // T-1903 (AD-3): the rules that are due, every five minutes.
  runAdsRules: (directory) =>
    sweepAdsRules({
      directory,
      tenancy: new Tenancy(bookkeepingDb.db),
      rules: new AdsRuleEngine(bookkeepingDb.db, { changes: adsChanges }),
      queue,
    }),
  askNextAdsReport: () => sendNextAdsReport({ slot: adsSlot, queue }),
  // T-1801: the Amazon app's secret reminders and authorisations at 20 of 25, daily; and the
  // reminders of eBay's signing key (T-1704).
  watchAmazonApp: async () => {
    const now = new Date();
    const keys = new EbaySigningKeyStore(handlerDb.db, platformKeys);
    // One channel's failure never keeps the other's reminders back; the job still fails and retries.
    const [amazon, ebay] = await Promise.allSettled([
      watchAmazonApp({
        secrets: appSecrets,
        count: new AmazonAppCount(handlerDb.db),
        notifier,
        now,
      }),
      watchEbaySigningKey({ keys, notifier, now }),
    ]);
    if (amazon.status === 'rejected') throw amazon.reason;
    if (ebay.status === 'rejected') throw ebay.reason;
    return amazon.value;
  },
  // T-1701 (ADR-108 5): the eBay signing key a platform admin asked for.
  makeSigningKey: () =>
    makeEbaySigningKey({
      keys: new EbaySigningKeyStore(handlerDb.db, platformKeys),
      ebay: ebayAdapter,
      reserve: (api) => ebayGovernor.reserveApp(api),
      logger: log,
    }),
  // T-1803: Amazon's emails with buyer messages, every 2 minutes (CS-6).
  readAmazonMail: async () => {
    if (amazonMailPassword === undefined) return;
    await readAmazonMailbox({
      mailbox: () =>
        openMailbox({
          server: mailboxServer({ mode: providerMode, mocksUrl: process.env.PROVIDER_MOCKS_URL }),
          user: AMAZON_MESSAGES_ADDRESS,
          password: amazonMailPassword,
        }),
      tenancy: syncPorts.tenancy,
      accounts: syncPorts.accounts,
      inbox: amazonInbox,
      vault: workerVault,
      clamd: { host: requireEnv('CLAMD_HOST'), port: Number(process.env.CLAMD_PORT ?? '3310') },
      notifier,
      queue,
      logger: log,
    });
  },
  // T-1503: the eBay termination's 10 days, hourly (EBAY-11).
  watchEbayTermination: (directory) =>
    watchEbayTermination({
      terminations: new EbayTerminationWatch(handlerDb.db),
      notifier,
      directory,
      queue,
      now: new Date(),
    }),
  // T-0801: the daily listing discovery (CAT-5).
  discoverListings: (directory) => sweepListingsDiscover({ directory, queue }),
  // SEC-12: platform admins' sign-ins, once per security sweep (T-0507, ADR-076).
  scanPlatform: () =>
    scanPlatformSecurity({
      signals: new PlatformSecuritySignals(handlerDb.db),
      notifications,
      notifier,
      thresholds: securityThresholds,
      logger: log,
    }),
});
const metrics = await startMetricsServer(
  queueMetrics({ boss, types: JOBS.map((def) => def.type) }),
  Number(process.env.METRICS_PORT ?? '9464'),
);
log.info({ event: 'worker.started' }, 'worker started');

// Docker allows 30 s (stop_grace_period) before SIGKILL: running jobs get 25 s to finish, and
// a job still running then is retried by another worker once its heartbeat lapses (NFR-3).
const shutdown = async (signal: string) => {
  log.info({ event: 'worker.stopping', status: signal }, 'worker stopping');
  metrics.close();
  await boss.stop({ graceful: true, timeout: 25_000 });
  await handlerDb.destroy();
  await bookkeepingDb.destroy();
  await closePlatformJobs();
  mailer.close();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
