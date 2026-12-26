import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { IncidentSchema, WorkspaceModulesSchema } from './auth.ts';

/**
 * The platform console (T-0504: PLAT-1, PLAT-2, PLAT-3, OPS-6; PS-032). Platform admins only, with
 * MFA, from an allowlisted network; the flag is checked again on every request. Every answer
 * holds IDs, workspace names, statuses, dates and counts, never a tenant's orders, customers,
 * finance or messages (PLAT-3), and there is no impersonation.
 */
const platformConsole = {
  auth: 'platform',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
} as const;

const NoBody = z.null();
const WorkspaceParams = z.object({ workspaceId: z.uuid() });
const Day = z.iso.date();

export const WorkspaceStatusSchema = z.enum(['active', 'suspended', 'archived']);

export const ConsoleWorkspaceSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    status: WorkspaceStatusSchema,
    status_changed_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
    modules: WorkspaceModulesSchema,
    /** Counts only (PLAT-2); orders per day is null until orders exist (M10). */
    counts: z.object({
      users: z.number().int().min(0),
      channel_accounts: z.number().int().min(0),
      /** T-2203: numbers only, never a company's name or an invited address (PLAT-3). */
      companies: z.number().int().min(0),
      /** Invites that still work: not accepted, not taken back and not run out. */
      open_invites: z.number().int().min(0),
      orders_per_day: z.number().int().min(0).nullable(),
    }),
  })
  .meta({ id: 'ConsoleWorkspace' });

const WorkspaceStatusChange = z
  .object({ id: z.uuid(), status: WorkspaceStatusSchema })
  .meta({ id: 'WorkspaceStatusChange' });

/** Every workspace with its status, modules and counts. */
export const listConsoleWorkspaces = defineRoute({
  id: 'listConsoleWorkspaces',
  method: 'GET',
  path: '/platform/workspaces',
  summary: 'List workspaces with counts only',
  responses: { 200: z.object({ items: z.array(ConsoleWorkspaceSchema) }) },
  ...platformConsole,
});

/** Suspends an active workspace: every session in it ends and nobody can sign in to it. 409 otherwise. */
export const suspendWorkspace = defineRoute({
  id: 'suspendWorkspace',
  method: 'POST',
  path: '/platform/workspaces/:workspaceId/suspend',
  summary: 'Suspend a workspace',
  params: WorkspaceParams,
  responses: { 202: WorkspaceStatusChange },
  ...platformConsole,
});

/** Reactivates a suspended workspace. An archived one answers 409: archive is final. */
export const reactivateWorkspace = defineRoute({
  id: 'reactivateWorkspace',
  method: 'POST',
  path: '/platform/workspaces/:workspaceId/reactivate',
  summary: 'Reactivate a suspended workspace',
  params: WorkspaceParams,
  responses: { 202: WorkspaceStatusChange },
  ...platformConsole,
});

/**
 * Archives (closes) an active or suspended workspace for good: sessions end, then a background
 * job runs the workspace_closure deletion, removes every membership and deletes the terms of
 * people left with no workspace (DEL-1). 409 if already archived.
 */
export const archiveWorkspace = defineRoute({
  id: 'archiveWorkspace',
  method: 'POST',
  path: '/platform/workspaces/:workspaceId/archive',
  summary: 'Archive (close) a workspace',
  params: WorkspaceParams,
  responses: { 202: WorkspaceStatusChange },
  ...platformConsole,
});

/**
 * Turns a workspace's modules on or off (PLAT-2, WEB-1, ADS-1): only the ones named change, and the
 * answer has them all. Audited. 409 for an archived workspace.
 */
export const setWorkspaceModules = defineRoute({
  id: 'setWorkspaceModules',
  method: 'PUT',
  path: '/platform/workspaces/:workspaceId/modules',
  summary: "Set a workspace's module toggles",
  params: WorkspaceParams,
  body: WorkspaceModulesSchema.partial()
    .strict()
    .refine((m) => Object.values(m).some((on) => on !== undefined), {
      message: 'must name a module',
    }),
  responses: { 200: WorkspaceModulesSchema },
  ...platformConsole,
});

export const PlatformFlagsSchema = z
  .object({
    /** TEN-8: open self sign-up; off at launch. */
    public_signup: z.boolean(),
    updated_at: z.iso.datetime().nullable(),
  })
  .meta({ id: 'PlatformFlags' });

export const getPlatformFlags = defineRoute({
  id: 'getPlatformFlags',
  method: 'GET',
  path: '/platform/flags',
  summary: 'Platform feature flags',
  responses: { 200: PlatformFlagsSchema },
  ...platformConsole,
});

/** Sets the platform flags; every change is audited. */
export const setPlatformFlags = defineRoute({
  id: 'setPlatformFlags',
  method: 'PUT',
  path: '/platform/flags',
  summary: 'Set platform feature flags',
  body: z.object({ public_signup: z.boolean() }).strict(),
  responses: { 200: PlatformFlagsSchema },
  ...platformConsole,
});

export const QueueOverviewSchema = z
  .object({
    type: z.string(),
    queued: z.number().int().min(0),
    active: z.number().int().min(0),
    failed: z.number().int().min(0),
    dead_letter: z.number().int().min(0),
  })
  .meta({ id: 'QueueOverview' });

/** Depth per job type (pg-boss's cached counts, which lag by up to a minute). */
export const getQueueOverview = defineRoute({
  id: 'getQueueOverview',
  method: 'GET',
  path: '/platform/jobs',
  summary: 'Job queue depth per type',
  responses: { 200: z.object({ items: z.array(QueueOverviewSchema) }) },
  ...platformConsole,
});

export const DeadLetterSchema = z
  .object({
    /** The id redrive takes. */
    id: z.uuid(),
    type: z.string(),
    workspace_id: z.uuid().nullable(),
    attempt: z.number().int().min(0).nullable(),
    /** The job record's code, e.g. handler_failed or invalid_envelope; never an error text. */
    error_code: z.string().nullable(),
    dead_lettered_at: z.iso.datetime(),
  })
  .meta({ id: 'DeadLetter' });

/** Dead-lettered jobs, newest first: IDs, type and error code only. */
export const listDeadLetters = defineRoute({
  id: 'listDeadLetters',
  method: 'GET',
  path: '/platform/jobs/dead-letters',
  summary: 'Dead-lettered jobs',
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
  responses: { 200: z.object({ items: z.array(DeadLetterSchema) }) },
  ...platformConsole,
});

/** Moves one dead-lettered job back to its queue (NFR-3); the others stay. 404 if it is not there. */
export const redriveDeadLetter = defineRoute({
  id: 'redriveDeadLetter',
  method: 'POST',
  path: '/platform/jobs/:type/dead-letters/:id/redrive',
  summary: 'Redrive one dead-lettered job',
  params: z.object({
    type: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
      .max(64),
    id: z.uuid(),
  }),
  responses: { 202: z.object({ id: z.uuid() }) },
  ...platformConsole,
});

export const ApiUsageSchema = z
  .object({
    workspace_id: z.uuid(),
    channel_account_id: z.uuid(),
    provider: z.string(),
    api: z.string(),
    /** The provider's own day: US Pacific for eBay, UTC for the rest. */
    day: Day,
    calls: z.number().int().min(0),
    cap: z.number().int().min(0).nullable(),
  })
  .meta({ id: 'ApiUsage' });

/** API usage against limits per provider and account (PLAT-2), fed by M07 onwards. */
export const listApiUsage = defineRoute({
  id: 'listApiUsage',
  method: 'GET',
  path: '/platform/api-usage',
  summary: 'API usage per provider and account',
  query: z.object({ from: Day.optional(), to: Day.optional() }),
  responses: { 200: z.object({ items: z.array(ApiUsageSchema) }) },
  ...platformConsole,
});

export const CredentialExpirySchema = z
  .object({
    /** Null for an app secret of the platform itself (PLAT-4), e.g. Amazon's LWA client secret. */
    workspace_id: z.uuid().nullable(),
    channel_account_id: z.uuid().nullable(),
    kind: z.string(),
    slot: z.enum(['current', 'next']),
    expires_at: z.iso.datetime(),
  })
  .meta({ id: 'CredentialExpiry' });

/** The credential-expiry calendar (PLAT-2): what expires within `within_days`. Never a value. */
export const listCredentialExpiry = defineRoute({
  id: 'listCredentialExpiry',
  method: 'GET',
  path: '/platform/credential-expiry',
  summary: 'Credentials expiring soon',
  query: z.object({ within_days: z.coerce.number().int().min(1).max(365).default(30) }),
  responses: { 200: z.object({ items: z.array(CredentialExpirySchema) }) },
  ...platformConsole,
});

const ServiceState = z.enum(['ok', 'error']);

export const PlatformHealthSchema = z
  .object({
    status: z.enum(['ok', 'degraded']),
    services: z.object({
      web: ServiceState,
      db_main: ServiceState,
      pii_vault: ServiceState,
      /** The worker finished its minute heartbeat in the last 150 seconds. */
      worker: ServiceState,
    }),
    worker_heartbeat_at: z.iso.datetime().nullable(),
    queue: z.object({
      queued: z.number().int().min(0),
      dead_letter: z.number().int().min(0),
    }),
    version: z.string(),
  })
  .meta({ id: 'PlatformHealth' });

/** System health (PLAT-2): the /healthz checks per service, the worker and the queue backlog. */
export const getPlatformHealth = defineRoute({
  id: 'getPlatformHealth',
  method: 'GET',
  path: '/platform/health',
  summary: 'System health',
  responses: { 200: PlatformHealthSchema },
  ...platformConsole,
});

export const getIncidentBanner = defineRoute({
  id: 'getIncidentBanner',
  method: 'GET',
  path: '/platform/incident-banner',
  summary: 'The incident banner',
  responses: { 200: z.object({ incident: IncidentSchema.nullable() }) },
  ...platformConsole,
});

/** Shows a banner to every signed-in user (GET /auth/session carries it); audited. */
export const setIncidentBanner = defineRoute({
  id: 'setIncidentBanner',
  method: 'PUT',
  path: '/platform/incident-banner',
  summary: 'Set the incident banner',
  body: z
    .object({
      message: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((m) => !m.includes('@'), 'No email addresses in the banner'),
      severity: z.enum(['info', 'warning', 'critical']),
    })
    .strict(),
  responses: { 200: z.object({ incident: IncidentSchema }) },
  ...platformConsole,
});

export const clearIncidentBanner = defineRoute({
  id: 'clearIncidentBanner',
  method: 'DELETE',
  path: '/platform/incident-banner',
  summary: 'Clear the incident banner',
  responses: { 204: NoBody },
  ...platformConsole,
});

/**
 * The app secrets the store keeps (PLAT-4, T-0505); the register lists each one.
 * `ebay.signing_key` is made by the worker (T-1701, ADR-108 5): nobody can set it.
 */
export const APP_SECRET_NAMES = [
  'amazon.lwa_client_id',
  'amazon.lwa_client_secret',
  'ads.client_id',
  'ads.client_secret',
  'ebay.client_id',
  'ebay.client_secret',
  'ebay.dev_id',
  'ebay.verification_token',
  'evri.client_id',
  'evri.client_secret',
  'ebay.signing_key',
] as const;

const SecretSlotSet = z.object({ set_at: z.iso.datetime() }).nullable();

export const AppSecretStatusSchema = z
  .object({
    name: z.enum(APP_SECRET_NAMES),
    /** When each slot was set; null when empty. Never the value (PLAT-4). */
    current: SecretSlotSet,
    next: SecretSlotSet,
  })
  .meta({ id: 'AppSecretStatus' });

/** Every app secret with the set-on date of each slot. Values are never returned. */
export const listAppSecrets = defineRoute({
  id: 'listAppSecrets',
  method: 'GET',
  path: '/platform/app-secrets',
  summary: 'App secrets: names and set-on dates only',
  responses: { 200: z.object({ items: z.array(AppSecretStatusSchema) }) },
  ...platformConsole,
});

/**
 * Sets one slot of an app secret (write-only). The value is never returned, logged or audited;
 * the audit row holds the name and slot. `next` holds Amazon's 7-day overlap (AMZ-10).
 */
export const setAppSecret = defineRoute({
  id: 'setAppSecret',
  method: 'PUT',
  path: '/platform/app-secrets/:name/:slot',
  summary: 'Set an app secret (write-only)',
  params: z.object({
    name: z.enum(APP_SECRET_NAMES).exclude(['ebay.signing_key']),
    slot: z.enum(['current', 'next']),
  }),
  body: z.object({ value: z.string().min(1).max(4096) }).strict(),
  responses: { 204: NoBody },
  ...platformConsole,
});

/** Makes `next` the current value; the old current one is deleted. 409 when there is no next. */
export const promoteAppSecret = defineRoute({
  id: 'promoteAppSecret',
  method: 'POST',
  path: '/platform/app-secrets/:name/promote',
  summary: 'Promote the next value of an app secret to current',
  params: z.object({ name: z.enum(APP_SECRET_NAMES) }),
  responses: { 204: NoBody },
  ...platformConsole,
});

const SigningKeySlot = z
  .object({ set_at: z.iso.datetime(), expires_at: z.iso.datetime() })
  .nullable();

/**
 * T-1701 (EBAY-6, ADR-108 5): the key that signs eBay's money calls for sellers in the UK and the
 * EU. The worker makes it at eBay and seals it; the key itself is never in any answer.
 */
export const EbaySigningKeySchema = z
  .object({
    /** The newest request. `waiting`: the worker makes it within two minutes. */
    state: z.enum(['none', 'waiting', 'made', 'failed']),
    requested_at: z.iso.datetime().nullable(),
    /** `failed` only: app_keys_missing, app_keys_refused, ebay_refused, daily_limit, no_answer. */
    error_code: z.string().nullable(),
    current: SigningKeySlot,
    /** A newer key, used once it is promoted (`promoteAppSecret`). */
    next: SigningKeySlot,
  })
  .meta({ id: 'EbaySigningKey' });

export const getEbaySigningKey = defineRoute({
  id: 'getEbaySigningKey',
  method: 'GET',
  path: '/platform/ebay-signing-key',
  summary: 'The eBay signing key: dates and the newest request only',
  responses: { 200: z.object({ signing_key: EbaySigningKeySchema }) },
  ...platformConsole,
});

/** Asks for a new key. The first is used at once; a later one waits as `next`. 409 while one is being made. Audited. */
export const requestEbaySigningKey = defineRoute({
  id: 'requestEbaySigningKey',
  method: 'POST',
  path: '/platform/ebay-signing-key',
  summary: 'Have a new eBay signing key made',
  responses: { 202: z.object({ signing_key: EbaySigningKeySchema }) },
  ...platformConsole,
});

/** The global maintenance switch (SAFE-3): on, every outbound write of every workspace waits. */
export const MaintenanceSchema = z
  .object({ maintenance: z.boolean(), updated_at: z.iso.datetime().nullable() })
  .meta({ id: 'Maintenance' });

export const getMaintenance = defineRoute({
  id: 'getMaintenance',
  method: 'GET',
  path: '/platform/maintenance',
  summary: 'The global maintenance switch',
  responses: { 200: MaintenanceSchema },
  ...platformConsole,
});

/**
 * Turns maintenance on (every workspace's provider writes wait; reads go on) or off (the waiting
 * writes are sent). Audited as platform.maintenance_changed.
 */
export const setMaintenance = defineRoute({
  id: 'setMaintenance',
  method: 'PUT',
  path: '/platform/maintenance',
  summary: 'Turn the global maintenance switch on or off',
  body: z.object({ maintenance: z.boolean() }).strict(),
  responses: { 200: MaintenanceSchema },
  ...platformConsole,
});

/** eBay's app-wide daily budget per API (EBAY-8), in the US Pacific day it resets on. */
export const EbayBudgetSchema = z
  .object({
    api: z.string(),
    day: Day,
    calls: z.number().int().min(0),
    cap: z.number().int().min(0),
    /** Calls at which non-urgent work stops (80% of cap). */
    non_urgent_limit: z.number().int().min(0),
    /** Calls at which everything stops (95% of cap); eBay itself is never reached. */
    hard_limit: z.number().int().min(0),
  })
  .meta({ id: 'EbayBudget' });

/**
 * EBAY-8: what eBay itself says, read hourly: `getRateLimits` for the app (no account) and
 * `getUserRateLimits` per account. One row per API and resource.
 */
export const EbayRateLimitSchema = z
  .object({
    /** Null for the app's own limits. */
    channel_account_id: z.uuid().nullable(),
    api_context: z.string(),
    api_name: z.string(),
    resource: z.string(),
    limit: z.number().int().min(0),
    remaining: z.number().int().min(0),
    reset_at: z.iso.datetime(),
    time_window_s: z.number().int().min(0),
    read_at: z.iso.datetime(),
  })
  .meta({ id: 'EbayRateLimit' });

/**
 * Usage against limits right now (RL-5): today's eBay budget per API, and today's calls per
 * provider, account and API, each written as the call is made; eBay's own figures as last read.
 */
export const getLiveApiUsage = defineRoute({
  id: 'getLiveApiUsage',
  method: 'GET',
  path: '/platform/api-usage/live',
  summary: 'API usage against limits, today, as it happens',
  responses: {
    200: z.object({
      ebay_budget: z.array(EbayBudgetSchema),
      ebay_rate_limits: z.array(EbayRateLimitSchema),
      items: z.array(ApiUsageSchema.extend({ updated_at: z.iso.datetime() })),
    }),
  },
  ...platformConsole,
});

/**
 * EBAY-11, DEL-1 (6), DEL-3 (T-1503, ADR-097 2): eBay terminated the operator's keyset, so every
 * eBay account of every workspace has its eBay buyer data destroyed within eBay's 10 days. IDs,
 * dates and counts only (PLAT-3).
 */
export const EbayTerminationSchema = z
  .object({
    id: z.uuid(),
    started_at: z.iso.datetime(),
    /** eBay's 10 days from the start: every deletion must have finished by then. */
    deadline_at: z.iso.datetime(),
    /** Set once every eBay account's ebay_termination deletion run has finished. */
    completed_at: z.iso.datetime().nullable(),
    /** eBay accounts (of every workspace) that existed when it started. */
    accounts_total: z.number().int().min(0),
    /** Those whose ebay_termination deletion run has finished. */
    accounts_done: z.number().int().min(0),
    /** Buyer records deleted by those runs. */
    records_deleted: z.number().int().min(0),
  })
  .meta({ id: 'EbayTermination' });

/** The eBay termination, if one was started (there is at most one). */
export const getEbayTermination = defineRoute({
  id: 'getEbayTermination',
  method: 'GET',
  path: '/platform/ebay-termination',
  summary: 'The eBay termination run and its progress',
  responses: { 200: z.object({ termination: EbayTerminationSchema.nullable() }) },
  ...platformConsole,
});

/**
 * Starts the eBay termination: for every eBay account of every workspace, the ebay_termination
 * deletion is queued at once (DEL-1 6); the console then shows its progress against the 10-day
 * deadline, and a critical platform notice is raised if a day is left with accounts not done.
 * The body must say `TERMINATE EBAY` exactly. Once only: 409 if one was started. Audited.
 */
export const startEbayTermination = defineRoute({
  id: 'startEbayTermination',
  method: 'POST',
  path: '/platform/ebay-termination',
  summary: 'Start the eBay termination (destroy all eBay buyer data within 10 days)',
  body: z.object({ confirm: z.literal('TERMINATE EBAY') }).strict(),
  responses: { 202: z.object({ termination: EbayTerminationSchema }) },
  ...platformConsole,
});

/**
 * DEL-3: the certificate of the eBay termination, a text file: when it started and finished,
 * and for every eBay account its workspace and account IDs, its deletion run, the run's finish
 * time and the records deleted. IDs and counts only. 404 when none was started; 409 until it
 * has completed.
 */
export const getEbayTerminationCertificate = defineRoute({
  id: 'getEbayTerminationCertificate',
  method: 'GET',
  path: '/platform/ebay-termination/certificate',
  summary: 'Download the certificate of the eBay termination',
  responses: { 200: FileDownloadSchema },
  ...platformConsole,
});

export const PlatformAuditEventSchema = z
  .object({
    id: z.uuid(),
    at: z.iso.datetime(),
    /** `refused`: an operator command that was refused. It names nobody. */
    result: z.enum(['done', 'refused']),
    /** Our own code, for example `workspace.status_changed`; `operator.refused` for a refused one. */
    action: z.string(),
    /** The platform admin who did it, or the operator whom a command was about. */
    user_id: z.uuid().nullable(),
    /** The workspace it was about, if any. The name is null when that workspace is gone. */
    workspace: z.object({ id: z.uuid(), name: z.string().nullable() }).nullable(),
    /** Our own codes, numbers and IDs only, never a word that somebody typed (PLAT-3). */
    details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  })
  .meta({ id: 'PlatformAuditEvent' });

/**
 * The platform audit, newest first (PLAT-1, ADR-110): what platform admins and the operator command
 * did, and which operator commands were refused.
 */
export const listPlatformAudit = defineRoute({
  id: 'listPlatformAudit',
  method: 'GET',
  path: '/platform/audit',
  summary: 'The platform audit, newest first',
  query: pageQuery.extend({
    /** London days, both included. */
    from: Day.optional(),
    to: Day.optional(),
    /** One of these two leaves refused commands out, as they name nobody. */
    workspace_id: z.uuid().optional(),
    user_id: z.uuid().optional(),
    action: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/)
      .max(64)
      .optional(),
    result: z.enum(['done', 'refused']).optional(),
  }),
  responses: { 200: pagedOf(PlatformAuditEventSchema) },
  ...platformConsole,
});

export const platformRoutes = [
  listConsoleWorkspaces,
  suspendWorkspace,
  reactivateWorkspace,
  archiveWorkspace,
  setWorkspaceModules,
  getPlatformFlags,
  setPlatformFlags,
  getQueueOverview,
  listDeadLetters,
  redriveDeadLetter,
  listApiUsage,
  listCredentialExpiry,
  getPlatformHealth,
  getIncidentBanner,
  setIncidentBanner,
  clearIncidentBanner,
  listAppSecrets,
  setAppSecret,
  promoteAppSecret,
  getEbaySigningKey,
  requestEbaySigningKey,
  getMaintenance,
  setMaintenance,
  getLiveApiUsage,
  getEbayTermination,
  startEbayTermination,
  getEbayTerminationCertificate,
  listPlatformAudit,
] as const;
