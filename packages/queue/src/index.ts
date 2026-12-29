/**
 * Job envelope, policies and scheduler helpers (T-0104, ADR-009). Queues are created by the
 * migrate job as ob_owner; the worker consumes them as ob_app.
 */
import { PgBoss, type ConstructorOptions } from 'pg-boss';
import { QUEUE_SCHEMA } from './schema.ts';

export const PACKAGE_NAME = '@omnibridge/queue';

export { QUEUE_SCHEMA };

/** Platform heartbeat: no workspace, runs every minute, proves the worker is consuming jobs. */
export const HEARTBEAT_QUEUE = 'platform-heartbeat';
export const HEARTBEAT_CRON = '* * * * *';

/**
 * A pg-boss that only sends (web): no maintenance, no cron and no DDL, which stay with the
 * worker and the migrate job (ADR-032). Two connections are enough for the jobs web enqueues.
 */
export function createQueueClient(connection: ConstructorOptions): PgBoss {
  return new PgBoss({
    ...connection,
    schema: QUEUE_SCHEMA,
    max: 2,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    reindex: false,
  });
}

export {
  assertHeavyCron,
  deadLetterName,
  deadLetterOptions,
  DEFAULT_HEAVY_WINDOW,
  defineJob,
  definePlatformJob,
  JobDefinitionError,
  parseEnvelope,
  queueOptions,
  schedulePlatformJob,
  type HeavyWindow,
  type JobDefinition,
  type JobDefinitionInput,
  type JobEnvelope,
  type PlatformJobDefinition,
  type RetryPolicy,
} from './job.ts';
export {
  JobQueue,
  GovernorWait,
  PermanentJobError,
  type ConcurrencyLimiter,
  type JobHandler,
  type JobRecordPatch,
  type JobRecordStore,
  type JobState,
  type PhasedHandler,
  type PreparingJob,
  type RunningJob,
  type SendInput,
  type WorkTuning,
} from './runtime.ts';
export { queueMetrics, type QueueMetricsOptions } from './metrics.ts';
export {
  auditRetentionJob,
  authLockNoticeJob,
  accessReviewJob,
  accessReviewSweepJob,
  forecastDailyJob,
  forecastDailySweepJob,
  housekeepingSweepJob,
  jobsRetentionJob,
  authInviteJob,
  authPasswordResetJob,
  authSignupMailsJob,
  auditRetentionSweepJob,
  filesScanJob,
  JOBS,
  listingMappedJob,
  amazonFirstCallJob,
  ebayFirstCallJob,
  listingsDiscoverJob,
  listingsDiscoverAccountsJob,
  stockRetentionJob,
  filesUnlistedJob,
  listingsDiscoverSweepJob,
  ordersSyncAccountsJob,
  ordersPiiExpiryJob,
  ordersOrphanSweepJob,
  ordersGroupRecomputeJob,
  labelsCreateJob,
  labelsFetchJob,
  labelsDiscardJob,
  shippingWatchJob,
  shippingWatchSweepJob,
  financeDailyJob,
  financeDailySweepJob,
  financeRetentionJob,
  remindersDueJob,
  remindersDueSweepJob,
  tokenWatchJob,
  tokenWatchSweepJob,
  ebayHourlyJob,
  ebayHourlySweepJob,
  adsProfilesJob,
  adsQueueJob,
  adsReportJob,
  adsRuleCareJob,
  adsRulesRetentionJob,
  adsRuleDryJob,
  adsRuleRunJob,
  adsRulesSweepJob,
  adsStructureJob,
  adsWatchJob,
  adsWatchSweepJob,
  type AdsReportPayload,
  type AdsRuleDryPayload,
  type AdsRulePayload,
  type AdsStructurePayload,
  amazonWatchJob,
  amazonWatchSweepJob,
  amazonKeepaliveJob,
  amazonReportJob,
  ebayMessagesJob,
  ebayMessagesKeepJob,
  amazonMessagesKeepJob,
  amazonMessageTestJob,
  amazonMailPollJob,
  ebayFeedbackJob,
  ebayStandardsJob,
  financeReadJob,
  amazonReviewRequestsJob,
  type AmazonReportPayload,
  amazonAppWatchJob,
  ebayTerminateJob,
  ebayAccountPurgeJob,
  ebayTerminationWatchJob,
  ordersSyncSweepJob,
  ordersOrphanSweepPlatformJob,
  notifyEmailJob,
  notifyPlatformEmailSweepJob,
  notifyRetentionJob,
  piiDeleteJob,
  piiExpiryJob,
  feedbackClearedJob,
  piiExpirySweepJob,
  PLATFORM_JOBS,
  platformDigestJob,
  securityScanJob,
  securityScanSweepJob,
  workspaceCloseJob,
  workspaceEndAccountsJob,
  syncPollJob,
  SYNC_STREAMS,
  type SyncStreamName,
} from './registry.ts';
export { JobAdmin, type DeadLetter, type QueueOverview, type RedriveOutcome } from './admin.ts';
export { deletionRunId, requestDeletion, type DeletionRequest } from './deletion.ts';
export { emailOnRaise, type EmailRecipients } from './notify.ts';
export {
  OUTBOUND_STALE_MS,
  OutboundQueue,
  outboundRecoverJob,
  outboundRecoverSweepJob,
  outboundSendJob,
  type OutboundWriteStore,
} from './outbound.ts';
export { shippingDispatchPorts } from './shipping.ts';
