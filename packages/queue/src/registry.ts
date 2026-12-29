import { DELETION_TRIGGERS, DeletionScope } from '@omnibridge/vault-client/schemas';
import { PII_DELETE_JOB_TYPE } from '@omnibridge/core';
import { z } from 'zod';
import {
  defineJob,
  definePlatformJob,
  type JobDefinition,
  type PlatformJobDefinition,
} from './job.ts';
import { outboundRecoverJob, outboundRecoverSweepJob, outboundSendJob } from './outbound.ts';

/**
 * Virus scan of an uploaded file (SEC-2, T-0105). If clamd is unreachable the job fails and
 * retries with backoff, and the file stays `scanning`: never clean by default (ADR-021).
 */
export const filesScanJob = defineJob({
  type: 'files.scan',
  payload: z.object({ file_id: z.uuid() }),
  retry: { limit: 8, delaySeconds: 15, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 600,
});

/**
 * Audit retention for one workspace (AUD-3): deletes its events older than 6 years. Sent once a
 * day per workspace by the sweep below; running it twice the same day deletes nothing more.
 */
export const auditRetentionJob = defineJob({
  type: 'audit.retention',
  payload: z.object({}),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 900,
});

/**
 * Lock notice (USR-5): the worker emails the locked user and the admins of this workspace. Web
 * only enqueues it, so a lock costs the same time for a real email and an unknown one (ADR-050).
 */
export const authLockNoticeJob = defineJob({
  type: 'auth.lock_notice',
  payload: z.object({ user_id: z.uuid(), locked_until: z.iso.datetime() }),
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 900 },
  expireInSeconds: 120,
});

/**
 * Password reset email (USR-7): the worker makes the 30-minute token and sends the link, so the
 * token never sits in the queue or the database.
 */
export const authPasswordResetJob = defineJob({
  type: 'auth.password_reset',
  payload: z.object({ user_id: z.uuid() }),
  // Few retries: a link sent late is little use, and the user can ask again.
  retry: { limit: 2, delaySeconds: 30 },
  expireInSeconds: 120,
});

/**
 * Invite email (USR-1, TEN-7): the worker makes the token, stores only its hash on the invite and
 * mails the link, so the token never sits in the queue. A retry makes a new link.
 */
export const authInviteJob = defineJob({
  type: 'auth.invite',
  payload: z.object({ invite_id: z.uuid() }),
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 900 },
  expireInSeconds: 120,
});

/**
 * The quarterly access review for one workspace (USR-9): creates the next review task when the
 * last one is 90 days old. Sent once a day per workspace by the sweep; a repeat creates nothing.
 */
export const accessReviewJob = defineJob({
  type: 'users.access_review',
  payload: z.object({}),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * T-2002 (FC-2): raises the low-stock notice of each SKU of one workspace whose cover is below its
 * lead time and safety days, and closes it when the cover is back. A repeat changes nothing.
 */
export const forecastDailyJob = defineJob({
  type: 'forecast.daily',
  payload: z.object({}),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 600,
});

/**
 * Job record retention for one workspace (F-M01-end-05): deletes finished job records and expired
 * leases older than 30 days. Sent once a day per workspace by the housekeeping sweep.
 */
export const jobsRetentionJob = defineJob({
  type: 'jobs.retention',
  payload: z.object({}),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/** INV-5: the stock change log of one workspace past its 3 years, sent by the housekeeping sweep. */
export const stockRetentionJob = defineJob({
  type: 'stock.retention',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * Stored files of one workspace that are older than a day and have no row, left by a crash or a
 * failed delete (ADR-103 6). Its own job, so a file that cannot be deleted holds up nothing else.
 * Sent once a day by the housekeeping sweep.
 */
export const filesUnlistedJob = defineJob({
  type: 'files.unlisted',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * One run of the deletion service (DEL-1): the vault hard-deletes the scope, then db-main keeps
 * the run log and tombstones (T-0403). The payload is a trigger and IDs, never PII (invariant 7a).
 * Sent through `requestDeletion`, which checks the trigger and scope fit.
 */
export const piiDeleteJob = defineJob({
  type: PII_DELETE_JOB_TYPE,
  payload: z.object({ trigger: z.enum(DELETION_TRIGGERS), scope: DeletionScope }).strict(),
  retry: { limit: 10, delaySeconds: 30, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 900,
});

/**
 * DEL-4: the words of one feedback were cleared by hand. The vault notes its ID in the off-site
 * journal, which only the deletion token may write, so a restore clears it again.
 */
export const feedbackClearedJob = defineJob({
  type: 'feedback.cleared',
  payload: z.object({ provider: z.enum(['amazon', 'ebay']), feedback_id: z.uuid() }).strict(),
  retry: { limit: 10, delaySeconds: 30, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 120,
});

/** The hourly PII expiry of one workspace (DEL-1 trigger 1, AT-8): records past delete_after. */
export const piiExpiryJob = defineJob({
  type: 'pii.expiry',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 900,
});

/**
 * One notification email to one recipient (T-0502: NTF-3, NTF-4): IDs only (invariant 7a). The
 * version is the notification's at raise time, so a re-raise that is not new, higher or
 * reopened queues nothing, and a retried job never sends twice (the sent record is per version).
 */
export const notifyEmailJob = defineJob({
  type: 'notify.email',
  payload: z
    .object({ notification_id: z.uuid(), user_id: z.uuid(), version: z.number().int().min(1) })
    .strict(),
  retry: { limit: 6, delaySeconds: 30, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 120,
});

/**
 * The security scan of one workspace (T-0503, SEC-12): counter rules over the audit log, the
 * auth events and the vault's read counts and canary reads. Every five minutes, keyed by slot.
 */
export const securityScanJob = defineJob({
  type: 'security.scan',
  payload: z.object({}).strict(),
  retry: { limit: 2, delaySeconds: 30, backoff: true, maxDelaySeconds: 120 },
  expireInSeconds: 240,
});

/**
 * Notification retention for one workspace (ADR-071 4a): hard-deletes notifications resolved more
 * than 90 days ago, with their read and email rows. Sent once a day by the housekeeping sweep.
 */
export const notifyRetentionJob = defineJob({
  type: 'notify.retention',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * Closing an archived workspace (PLAT-2, DEL-1): queues the workspace_closure deletion, removes
 * every membership, then deletes the terms of people left with no workspace (ADR-058b), and queues
 * the end of its connections. Sent once by the console's archive, keyed `closure:<workspace>`; every
 * step is safe to repeat.
 */
export const workspaceCloseJob = defineJob({
  type: 'workspace.close',
  payload: z.object({}).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * The connections of an archived workspace (PLAT-2, DEL-1, AD-5): its advertising rules stop, every
 * account is archived and its sign-in deleted, and its marketplace data goes on day 10. Queued by
 * workspace.close, then daily, which is what brings the eBay accounts to their day 10.
 */
export const workspaceEndAccountsJob = defineJob({
  type: 'workspace.end_accounts',
  payload: z.object({}).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 600,
});

/** The incremental sync streams (INT-8); each adds its name here with its module. */
export const SYNC_STREAMS = ['ebay.orders', 'website.orders', 'amazon.orders'] as const;
export type SyncStreamName = (typeof SYNC_STREAMS)[number];

/**
 * One incremental poll of one account and stream (T-0701: INT-2, INT-8): the job → governor →
 * parser → cursor path. Polls of one account run one at a time, in order. A parser failure ends
 * the job at once (PermanentJobError, INT-5). The order streams are sent by
 * `orders.sync_accounts`: Amazon's every 2 minutes, eBay's every 5 (M10, T-1801, CAP-6).
 */
export const syncPollJob = defineJob({
  type: 'sync.poll',
  payload: z.object({ stream: z.enum(SYNC_STREAMS) }).strict(),
  serialPerAccount: true,
  retry: { limit: 4, delaySeconds: 60, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 600,
});

/**
 * CAT-6: a listing's mapping changed (map, remap or unmap), sent in the same transaction as the
 * change. IDs only. Its handler runs the listeners M09 (stock back-fill, mode reset) and M10
 * (write-once snapshots) register; each listener is idempotent.
 */
export const listingMappedJob = defineJob({
  type: 'catalogue.listing_mapped',
  payload: z
    .object({
      listing_id: z.uuid(),
      master_sku_id: z.uuid().nullable(),
      previous_master_sku_id: z.uuid().nullable(),
    })
    .strict(),
  retry: { limit: 10, delaySeconds: 30, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 300,
});

/**
 * CAT-5: one complete listing scan of one account (on connect and daily). Provider calls run
 * outside any transaction; each page is upserted by (account, external SKU) in its own short one.
 */
export const listingsDiscoverJob = defineJob({
  type: 'listings.discover',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 4, delaySeconds: 120, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 1_800,
});

/**
 * AMZ-6 (6): the first call after a seller authorised (marketplace participations): it proves the
 * token and the seller ID and confirms the UK marketplace, then starts the first sync. Once per
 * authorisation; it runs again on a lost answer.
 */
export const amazonFirstCallJob = defineJob({
  type: 'amazon.first_call',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 8, delaySeconds: 30, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 300,
});

/**
 * EBAY-1, EBAY-4 (ADR-123): the first call after an eBay sign-in: which shop it was. Until eBay has
 * answered, nothing else of the account is read or written. A shop that is refused loses its sign-in.
 */
export const ebayFirstCallJob = defineJob({
  type: 'ebay.first_call',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 8, delaySeconds: 30, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 300,
});

/** CAT-5: the daily fan-out inside one workspace: one listings.discover job per sales account. */
export const listingsDiscoverAccountsJob = defineJob({
  type: 'listings.discover_accounts',
  payload: z.object({}).strict(),
  retry: { limit: 4, delaySeconds: 60, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 300,
});

/**
 * M10 (CAP-6, EBAY-6): one sync.poll per connected eBay and website account for its order stream,
 * every 5 minutes, keyed by the 5-minute slot so a second sweep in the slot sends none.
 */
export const ordersSyncAccountsJob = defineJob({
  type: 'orders.sync_accounts',
  payload: z.object({}).strict(),
  retry: { limit: 2, delaySeconds: 30, backoff: true, maxDelaySeconds: 120 },
  expireInSeconds: 240,
});

/**
 * DEL-1 (ADR-068): an order was dispatched or delivered, so its buyer record's expiry moves to
 * that date plus the PII window. IDs only (invariant 7a); the vault journals the change.
 */
export const ordersPiiExpiryJob = defineJob({
  type: 'orders.pii_expiry',
  // `void`: a label void undid a dispatch (ADR-089 3); the date is worked out again.
  payload: z
    .object({ order_id: z.uuid(), reason: z.enum(['dispatch', 'delivery', 'void']) })
    .strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * ORD-9 (C3.2): recompute one channel account's same-buyer groups after its orders changed. The
 * vault's `match` capability names the orders that share a buyer, then db-main links them under an
 * advisory lock per account. IDs only; one account at a time.
 */
export const ordersGroupRecomputeJob = defineJob({
  type: 'orders.group_recompute',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 300,
});

/**
 * FA-10: the nightly orphan sweep of one workspace. Vault order records that no db-main order
 * points at (a db-main write failed after the vault write) are expired now, so the hourly expiry
 * run deletes them. Compared by ID only.
 */
export const ordersOrphanSweepJob = defineJob({
  type: 'orders.orphan_sweep',
  payload: z.object({}).strict(),
  retry: { limit: 4, delaySeconds: 300, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 1_800,
});

/**
 * Every workspace job type the app runs. The migrate job creates a queue and a dead-letter queue
 * for each one as ob_owner (ADR-032), and the worker registers a handler for each. Provider
 * modules add their job types here (M07 onwards).
 */
/**
 * SHIP-3, EVRI-3 (T-1201): buy the labels of one shipment, then store their files in pii-vault.
 * The envelope's account is the carrier account. Each parcel row exists before the call and is
 * moved on from the state it is in, so a retry never buys a parcel twice; a full carrier cap is a
 * governor wait (RL-4). IDs only.
 */
export const labelsCreateJob = defineJob({
  type: 'labels.create',
  payload: z.object({ shipment_id: z.uuid() }).strict(),
  retry: { limit: 8, delaySeconds: 30, backoff: true, maxDelaySeconds: 900 },
  expireInSeconds: 900,
});

/** SHP-5, EVRI-5: fetch a stored shipment's labels again by barcode. Never buys a parcel. */
export const labelsFetchJob = defineJob({
  type: 'labels.fetch',
  payload: z.object({ shipment_id: z.uuid() }).strict(),
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 600,
});

/** SHP-5: a voided shipment's label files go from the vault at once (invariant 11). */
export const labelsDiscardJob = defineJob({
  type: 'labels.discard',
  payload: z.object({ shipment_id: z.uuid() }).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * T-1202, every ten minutes per workspace: a label's push unconfirmed 4 hours after the label
 * raises its critical alert (TRK-2, AT-13); an order neither dispatched nor cancelled 30 days
 * after placement raises one warning, resolved once it is (PRD 7.3).
 */
export const shippingWatchJob = defineJob({
  type: 'shipping.watch',
  payload: z.object({}).strict(),
  retry: { limit: 3, delaySeconds: 60, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 300,
});

/** Every ten minutes: one shipping.watch job per workspace. */
export const shippingWatchSweepJob = definePlatformJob({
  type: 'shipping.watch-sweep',
  cron: '*/10 * * * *',
  heavy: false,
});

/** EBAY-8, EBAY-5: one workspace's hourly read of eBay's own limits (and the app's, once). */
export const ebayHourlyJob = defineJob({
  type: 'ebay.hourly',
  payload: z.object({}).strict(),
  retry: { limit: 2, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_200 },
  expireInSeconds: 600,
});

/** Hourly: one ebay.hourly job per workspace. */
export const ebayHourlySweepJob = definePlatformJob({
  type: 'ebay.hourly-sweep',
  cron: '7 * * * *',
  heavy: false,
});

/**
 * T-1801 (AMZ-11 to AMZ-13): one workspace's Amazon accounts, hourly: a revoked one starts its
 * 10-day clock, admins are warned on days 1, 5 and 9, and day 10 queues its deletion run.
 */
export const amazonWatchJob = defineJob({
  type: 'amazon.watch',
  payload: z.object({}).strict(),
  retry: { limit: 3, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 600,
});

/**
 * AMZ-11: one cheap call for an Amazon account with no successful call in 7 days, so Amazon never
 * deletes its unused keys (90 days). Queued by amazon.watch, weekly per account.
 */
export const amazonKeepaliveJob = defineJob({
  type: 'amazon.keepalive',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 5, delaySeconds: 300, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * T-1802 (HLT-1, CS-4): one of an Amazon account's daily reports. Queued by amazon.watch, daily per
 * account and report. While Amazon builds the report the job waits; a report that failed is asked
 * for again on the next try.
 */
const AmazonReportPayloadSchema = z
  .object({ report: z.enum(['health', 'feedback', 'returns']) })
  .strict();
export type AmazonReportPayload = z.infer<typeof AmazonReportPayloadSchema>;
export const amazonReportJob = defineJob({
  type: 'amazon.report',
  payload: AmazonReportPayloadSchema,
  serialPerAccount: true,
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 7_200 },
  expireInSeconds: 600,
});

/** T-1901 (ADS-2): asks Amazon which UK Ads profiles a consent has. Queued by web. */
export const adsProfilesJob = defineJob({
  type: 'ads.profiles',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 4, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 300,
});

/**
 * T-1901 (ADS-3, ADS-4): queues a profile's daily reports, then reads its campaigns, ad groups and
 * targets. Queued when a profile is picked, and daily by ads.watch.
 */
const AdsStructurePayloadSchema = z.object({ profile_id: z.uuid() }).strict();
export type AdsStructurePayload = z.infer<typeof AdsStructurePayloadSchema>;
export const adsStructureJob = defineJob({
  type: 'ads.structure',
  payload: AdsStructurePayloadSchema,
  serialPerAccount: true,
  retry: { limit: 4, delaySeconds: 300, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 1_800,
});

/**
 * T-1901 (ADS-4, ADR-116 10): the one report of the whole platform that runs. ads.queue gave it the
 * place; the job asks Amazon for it, waits while it is built, stores it and gives the place back.
 */
const AdsReportPayloadSchema = z.object({ report_id: z.uuid() }).strict();
export type AdsReportPayload = z.infer<typeof AdsReportPayloadSchema>;
export const adsReportJob = defineJob({
  type: 'ads.report',
  payload: AdsReportPayloadSchema,
  serialPerAccount: true,
  retry: { limit: 3, delaySeconds: 60, backoff: true, maxDelaySeconds: 300 },
  expireInSeconds: 600,
});

/** T-1901 (AD-5): one workspace's Ads accounts, hourly: the clock, the warnings, the daily reads. */
export const adsWatchJob = defineJob({
  type: 'ads.watch',
  payload: z.object({}).strict(),
  retry: { limit: 3, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 600,
});

/**
 * T-1903 (AD-3): one run of an advertising rule whose time has come, one dry run an admin asked for,
 * and hourly what the rules left open. A run and its edits are one transaction (ADR-116 15).
 */
const AdsRulePayloadSchema = z.object({ rule_id: z.uuid() }).strict();
export type AdsRulePayload = z.infer<typeof AdsRulePayloadSchema>;
export const adsRuleRunJob = defineJob({
  type: 'ads.rule_run',
  payload: AdsRulePayloadSchema,
  serialPerAccount: true,
  retry: { limit: 4, delaySeconds: 60, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 600,
});
const AdsRuleDryPayloadSchema = z.object({ run_id: z.uuid() }).strict();
export type AdsRuleDryPayload = z.infer<typeof AdsRuleDryPayloadSchema>;
export const adsRuleDryJob = defineJob({
  type: 'ads.rule_dry',
  payload: AdsRuleDryPayloadSchema,
  serialPerAccount: true,
  retry: { limit: 2, delaySeconds: 10, backoff: true, maxDelaySeconds: 60 },
  expireInSeconds: 600,
});
export const adsRuleCareJob = defineJob({
  type: 'ads.rule_care',
  payload: z.object({}).strict(),
  retry: { limit: 3, delaySeconds: 60, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 600,
});

/** ADR-121 (8): the run log of one workspace's rules past its 13 months, by the housekeeping sweep. */
export const adsRulesRetentionJob = defineJob({
  type: 'ads.rules_retention',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/** Every five minutes: the rules that are due, and once an hour their care. */
export const adsRulesSweepJob = definePlatformJob({
  type: 'ads.rules-sweep',
  cron: '*/5 * * * *',
  heavy: false,
});

/** Hourly: one ads.watch job per workspace. */
export const adsWatchSweepJob = definePlatformJob({
  type: 'ads.watch-sweep',
  cron: '41 * * * *',
  heavy: false,
});

/** Every minute: the next Ads report, when none runs and the day has one left (ADS-4). */
export const adsQueueJob = definePlatformJob({
  type: 'ads.queue',
  cron: '* * * * *',
  heavy: false,
});

/**
 * T-1502 (CS-1): one eBay account's new messages, every 15 minutes, queued by orders.sync_accounts.
 * A long first read waits a minute between parts and goes on where it was.
 */
export const ebayMessagesJob = defineJob({
  type: 'ebay.messages',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 2, delaySeconds: 60, backoff: true, maxDelaySeconds: 300 },
  expireInSeconds: 840,
});

/**
 * CS-2: something was written in an eBay conversation, so all its messages stay until 30 days
 * after that. IDs only; the vault journals the change. Queued with the message, so it is never lost.
 */
export const ebayMessagesKeepJob = defineJob({
  type: 'ebay.messages_keep',
  payload: z.object({ conversation_id: z.uuid() }).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/** CS-6: the same for an Amazon conversation, queued with each message that comes in or goes out. */
export const amazonMessagesKeepJob = defineJob({
  type: 'amazon.messages_keep',
  payload: z.object({ conversation_id: z.uuid() }).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/** CS-6: the test email to an account's inbound address. Its own answer says when it failed. */
export const amazonMessageTestJob = defineJob({
  type: 'amazon.message_test',
  payload: z.object({ test_id: z.uuid() }).strict(),
  retry: { limit: 2, delaySeconds: 15, backoff: true, maxDelaySeconds: 60 },
  expireInSeconds: 300,
});

/**
 * T-1502 (CS-3): one eBay account's seller feedback, every 2 hours (EBAY-6), queued by
 * orders.sync_accounts. A retry reads again from the newest; what is stored stays.
 */
export const ebayFeedbackJob = defineJob({
  type: 'ebay.feedback',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 2, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_800 },
  expireInSeconds: 840,
});

/**
 * T-1502 (HLT-2): one eBay account's seller standards, once a London day. eBay allows 100 of these
 * calls a day for the whole app and a run makes two, so it is tried again only once.
 */
export const ebayStandardsJob = defineJob({
  type: 'ebay.standards',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 1, delaySeconds: 3_600, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * T-1701 (FEE-1, FEE-4): one Amazon or eBay account's fees and payouts, every 6 hours, queued by
 * orders.sync_accounts. A wait for the rate limit goes on from the last day that was stored.
 */
export const financeReadJob = defineJob({
  type: 'finance.read',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 7_200 },
  expireInSeconds: 1_800,
});

/**
 * CS-5: one Amazon account's review requests, once a day while they are switched on. What is done
 * is kept per order, so a wait for the rate limit or a retry goes on with the next order.
 */
export const amazonReviewRequestsJob = defineJob({
  type: 'amazon.review_requests',
  payload: z.object({}).strict(),
  serialPerAccount: true,
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 7_200 },
  expireInSeconds: 600,
});

/** AMZ-2, AMZ-10: the Amazon app's own limits, daily: authorisations at 20, secret reminders. */
export const amazonAppWatchJob = definePlatformJob({
  type: 'amazon.app-watch',
  cron: '45 7 * * *',
  heavy: false,
});

/** Hourly: one amazon.watch job per workspace. */
export const amazonWatchSweepJob = definePlatformJob({
  type: 'amazon.watch-sweep',
  cron: '23 * * * *',
  heavy: false,
});

/** EBAY-5: one workspace's refresh tokens against their end dates, daily. */
export const tokenWatchJob = defineJob({
  type: 'connections.token_watch',
  payload: z.object({}).strict(),
  retry: { limit: 3, delaySeconds: 300, backoff: true, maxDelaySeconds: 3600 },
  expireInSeconds: 300,
});

/** Daily, 08:00 London: one connections.token_watch job per workspace. */
export const tokenWatchSweepJob = definePlatformJob({
  type: 'connections.token-watch-sweep',
  cron: '0 8 * * *',
  heavy: false,
});

/**
 * T-1601 (REC-2, EXP-5): one workspace's recurring entries due up to today, then its unpaid-bill
 * reminders. Daily, and once more when a template due today is added; a repeat finds nothing to do.
 */
export const financeDailyJob = defineJob({
  type: 'finance.daily',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 900,
});

/**
 * T-1401 (TOOL-1): tells whom each reminder of one workspace that is now due is for. A repeat finds
 * nothing left to tell.
 */
export const remindersDueJob = defineJob({
  type: 'reminders.due',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  expireInSeconds: 300,
});

/**
 * T-1601 (EXP-6, PAY-6, PRD 7.3): one workspace's expenses, payroll records and files past their
 * retention are deleted. A repeat deletes nothing more.
 */
export const financeRetentionJob = defineJob({
  type: 'finance.retention',
  payload: z.object({}).strict(),
  retry: { limit: 5, delaySeconds: 300, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 900,
});

/** Daily, 06:15 London: one finance.daily and one finance.retention job per workspace. */
export const financeDailySweepJob = definePlatformJob({
  type: 'finance.daily-sweep',
  cron: '15 6 * * *',
  heavy: false,
});

/**
 * T-1503, T-1805 (EBAY-11, DEL-1 6): the eBay termination in one workspace: each eBay account is
 * archived at once, and its deletion queued for an hour later. Keyed by termination and workspace, so
 * a repeat queues nothing.
 */
export const ebayTerminateJob = defineJob({
  type: 'ebay.terminate',
  payload: z.object({ termination_id: z.uuid() }).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 300,
});

/**
 * T-1805 (EBAY-11, DEL-1 6, PRD 7.3): one terminated eBay account: its data goes from db-main, and
 * the ebay_termination deletion of its buyer records is queued with it. Without a termination it is
 * an account of an archived workspace (DEL-1 7). Longer than the purge's own 9 minutes.
 */
export const ebayAccountPurgeJob = defineJob({
  type: 'ebay.account_purge',
  payload: z.object({ termination_id: z.uuid().optional() }).strict(),
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  expireInSeconds: 600,
});

/** T-1503: hourly, the eBay termination's 10 days: a day left with accounts not done alerts. */
export const ebayTerminationWatchJob = definePlatformJob({
  type: 'ebay.termination-watch',
  cron: '23 * * * *',
  heavy: false,
});

export const JOBS: readonly JobDefinition[] = [
  filesScanJob,
  auditRetentionJob,
  authLockNoticeJob,
  authPasswordResetJob,
  authInviteJob,
  accessReviewJob,
  forecastDailyJob,
  jobsRetentionJob,
  piiDeleteJob,
  piiExpiryJob,
  feedbackClearedJob,
  notifyEmailJob,
  securityScanJob,
  notifyRetentionJob,
  workspaceCloseJob,
  workspaceEndAccountsJob,
  syncPollJob,
  outboundSendJob,
  outboundRecoverJob,
  listingMappedJob,
  amazonFirstCallJob,
  ebayFirstCallJob,
  amazonWatchJob,
  amazonKeepaliveJob,
  amazonReportJob,
  amazonReviewRequestsJob,
  adsProfilesJob,
  adsStructureJob,
  adsReportJob,
  adsWatchJob,
  adsRuleRunJob,
  adsRuleDryJob,
  adsRuleCareJob,
  adsRulesRetentionJob,
  ebayMessagesJob,
  ebayMessagesKeepJob,
  amazonMessagesKeepJob,
  amazonMessageTestJob,
  ebayFeedbackJob,
  ebayStandardsJob,
  financeReadJob,
  listingsDiscoverJob,
  listingsDiscoverAccountsJob,
  stockRetentionJob,
  filesUnlistedJob,
  ordersSyncAccountsJob,
  ordersPiiExpiryJob,
  ordersOrphanSweepJob,
  ordersGroupRecomputeJob,
  labelsCreateJob,
  labelsFetchJob,
  labelsDiscardJob,
  shippingWatchJob,
  tokenWatchJob,
  ebayHourlyJob,
  ebayTerminateJob,
  ebayAccountPurgeJob,
  financeDailyJob,
  financeRetentionJob,
  remindersDueJob,
];

/**
 * The daily audit retention sweep (AUD-3): lists every workspace as ob_platform and sends one
 * audit.retention job each. Heavy, so it runs in the low-traffic window (02:30 London).
 */
export const auditRetentionSweepJob = definePlatformJob({
  type: 'audit.retention-sweep',
  cron: '30 2 * * *',
  heavy: true,
});

/** The daily access review sweep (USR-9): one users.access_review job per workspace (03:00). */
export const accessReviewSweepJob = definePlatformJob({
  type: 'users.access-review-sweep',
  cron: '0 3 * * *',
  heavy: false,
});

/** T-2002 (FC-2): one forecast.daily job per workspace, before the working day (05:30 London). */
export const forecastDailySweepJob = definePlatformJob({
  type: 'forecast.daily-sweep',
  cron: '30 5 * * *',
  heavy: false,
});

/**
 * The daily housekeeping sweep (T-0207, 02:45 London): deletes ended sessions and used or expired
 * reset links (user-level, no workspace), then sends one jobs.retention job per workspace.
 */
export const housekeepingSweepJob = definePlatformJob({
  type: 'housekeeping.daily-sweep',
  cron: '45 2 * * *',
  heavy: true,
});

/**
 * The hourly PII expiry sweep (ARCHITECTURE 6.2): one pii.expiry job per workspace, five minutes
 * past every hour. Light, so it runs around the clock (records past delete_after go within the hour).
 */
export const piiExpirySweepJob = definePlatformJob({
  type: 'pii.expiry-sweep',
  cron: '5 * * * *',
  heavy: false,
});

/**
 * Critical platform notices (NTF-2, NTF-3): every minute, emails each platform admin about each
 * one not yet sent at its current version. Light, and a run with nothing to send is one query.
 */
export const notifyPlatformEmailSweepJob = definePlatformJob({
  type: 'notify.platform-email-sweep',
  cron: '* * * * *',
  heavy: false,
});

/**
 * Open sign-up (TEN-8): every minute, mails a link to each email that asked for one, and lets go of
 * requests past their 24 hours. Light, and a run with nothing to send is one query.
 */
export const authSignupMailsJob = definePlatformJob({
  type: 'auth.signup-mails',
  cron: '* * * * *',
  heavy: false,
});

/** SEC-12: one security.scan job per workspace every five minutes (T-0503). */
export const securityScanSweepJob = definePlatformJob({
  type: 'security.scan-sweep',
  cron: '*/5 * * * *',
  heavy: false,
});

/**
 * OPS-6: the daily health digest to every platform admin at 07:00 London (counts only). Light;
 * a second run the same day sends nothing (one sent record per admin and day).
 */
export const platformDigestJob = definePlatformJob({
  type: 'platform.health-digest',
  cron: '0 7 * * *',
  heavy: false,
});

/** CAT-5: the daily listing discovery, one listings.discover job per connected sales account. */
export const listingsDiscoverSweepJob = definePlatformJob({
  type: 'listings.discover-sweep',
  cron: '15 3 * * *',
  heavy: true,
});

/**
 * M10, T-1801 (CAP-6): one orders.sync_accounts job per workspace every 2 minutes, and on each
 * 5-minute mark too, so every eBay slot starts on time. Light.
 */
export const ordersSyncSweepJob = definePlatformJob({
  type: 'orders.sync-sweep',
  cron: '*/2,5,15,25,35,45,55 * * * *',
  heavy: false,
});

/**
 * T-2203 (NFR-3): every minute, ends the serial jobs pg-boss itself failed, so one job whose worker
 * died or ran out of time never holds back its account. Light: one indexed read when there is none.
 */
export const queueReleaseFailedJob = definePlatformJob({
  type: 'queue.release-failed',
  cron: '* * * * *',
  heavy: false,
});

/**
 * T-1401 (TOOL-1): every minute, one reminders.due job per workspace with a reminder to tell of.
 * Light: one indexed read per workspace.
 */
export const remindersDueSweepJob = definePlatformJob({
  type: 'reminders.due-sweep',
  cron: '* * * * *',
  heavy: false,
});

/**
 * T-1803 (CS-6): Amazon's emails with buyer messages, every 2 minutes. One mailbox serves every
 * workspace, so the job has none: whose an email is, its address says. Light: one connection.
 */
export const amazonMailPollJob = definePlatformJob({
  type: 'amazon.mail-poll',
  cron: '*/2 * * * *',
  heavy: false,
});

/**
 * ADR-108 (5): makes the eBay signing key a platform admin asked for, within 2 minutes. Light: a run
 * with nothing asked is one query.
 */
export const ebaySigningKeyJob = definePlatformJob({
  type: 'ebay.signing-key',
  cron: '*/2 * * * *',
  heavy: false,
});

/** FA-10: the nightly orphan sweep, one orders.orphan_sweep job per workspace (03:40 London). */
export const ordersOrphanSweepPlatformJob = definePlatformJob({
  type: 'orders.orphan-sweep',
  cron: '40 3 * * *',
  heavy: true,
});

/**
 * Every platform job with a cron (no workspace). The migrate job creates their queues, and the
 * worker schedules and consumes each one.
 */
export const PLATFORM_JOBS: readonly PlatformJobDefinition[] = [
  auditRetentionSweepJob,
  accessReviewSweepJob,
  forecastDailySweepJob,
  housekeepingSweepJob,
  piiExpirySweepJob,
  notifyPlatformEmailSweepJob,
  authSignupMailsJob,
  securityScanSweepJob,
  platformDigestJob,
  outboundRecoverSweepJob,
  listingsDiscoverSweepJob,
  ordersSyncSweepJob,
  queueReleaseFailedJob,
  ordersOrphanSweepPlatformJob,
  shippingWatchSweepJob,
  tokenWatchSweepJob,
  ebayHourlySweepJob,
  ebayTerminationWatchJob,
  financeDailySweepJob,
  amazonWatchSweepJob,
  adsWatchSweepJob,
  adsRulesSweepJob,
  adsQueueJob,
  amazonAppWatchJob,
  amazonMailPollJob,
  ebaySigningKeyJob,
  remindersDueSweepJob,
];
