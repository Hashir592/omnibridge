/**
 * The platform console (T-0504: PLAT-1, PLAT-2, PLAT-3, OPS-6). The contract layer has already
 * checked the caller: a platform admin with MFA, from an allowlisted network, read again on this
 * request (AuthService.resolvePlatform). Every database call checks the admin once more, and every
 * answer holds IDs, workspace names, statuses, dates and counts only (PLAT-3).
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  addDays,
  ApiError,
  londonInstant,
  providerDay,
  PROVIDERS,
  type TenantRunner,
} from '@omnibridge/core';
import { MODULE_TOGGLES, pageOffset, pageResult, type platformRoutes } from '@omnibridge/contract';
import { Secret } from '@omnibridge/crypto';
import {
  LWA_SECRET_LIFETIME_DAYS,
  type AppSecretStore,
  type AuditLog,
  type EbaySigningKeyStatus,
  type EbaySigningKeyStore,
  type EbayTermination,
  type PlatformConsole,
  type WorkspaceStatus,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  ebayTerminateJob,
  workspaceCloseJob,
  type JobAdmin,
  type JobQueue,
} from '@omnibridge/queue';
import type { AmazonAppOptions } from './amazon.ts';
import type { Handlers } from './contract.ts';
import { mainDbLines } from './deletion-certificate.ts';

export interface PlatformOptions {
  console: Pick<
    PlatformConsole,
    | 'workspaces'
    | 'setWorkspaceStatus'
    | 'setModule'
    | 'flags'
    | 'setPublicSignup'
    | 'incidentBanner'
    | 'setIncidentBanner'
    | 'audit'
    | 'apiUsage'
    | 'credentialExpiry'
    | 'jobRecords'
    | 'maintenance'
    | 'setMaintenance'
    | 'liveUsage'
    | 'ebayBudget'
    | 'ebayRateLimits'
    | 'ebayTermination'
    | 'startEbayTermination'
    | 'ebayTerminationLines'
    | 'auditEvents'
    | 'countAuditEvents'
  >;
  /**
   * SAFE-3: turning maintenance off sends every workspace's held writes at once (T-0702); the
   * ten-minute recovery sweep is the safety net. Without it they wait for the sweep.
   */
  outbound?: {
    maintenanceWorkspaces(): Promise<string[]>;
    resume(ctx: Parameters<Parameters<TenantRunner['runWorkspace']>[1]>[0]): Promise<number>;
  };
  /** The app secrets store (T-0505, PLAT-4); without it those routes answer 503. */
  secrets?: Pick<AppSecretStore, 'list' | 'set' | 'promote'>;
  /** ADR-108 (5): dates and requests of the eBay signing key, never the key; else 503. */
  signingKey?: Pick<EbaySigningKeyStore, 'status' | 'request'>;
  /** PLAT-2 (T-1801): the Amazon app's authorisations and secret dates; else 503. */
  amazonApp?: AmazonAppOptions;
  /** The queue as the console sees it; without it the job routes answer 503. */
  jobs?: Pick<JobAdmin, 'overview' | 'deadLetters' | 'redrive' | 'lastHeartbeat'>;
  /** Queues the workspace.close job in the archive's own transaction. */
  queue: Pick<JobQueue, 'send'>;
  /** The workspace's own audit log: a status or module change shows there too (T-0211). */
  audit: Pick<AuditLog, 'record'>;
  tenancy: TenantRunner;
  /** The /healthz checks (PLAT-2 system health). */
  checks: { dbMain: () => Promise<boolean>; dbPii: () => Promise<boolean> };
  version: string;
  logger: Logger;
  now?: () => Date;
}

/** The worker finishes its heartbeat job every minute; older than this, it is down. */
export const WORKER_HEARTBEAT_MAX_AGE_MS = 150_000;
/** The longest API usage range one call may ask for. */
const MAX_USAGE_DAYS = 92;
const DAY_MS = 86_400_000;

const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));
const notFound = () => new ApiError({ status: 404, code: 'not_found' });
const conflict = (detail: string) => new ApiError({ status: 409, code: 'conflict', detail });

async function check(fn: () => Promise<boolean>): Promise<'ok' | 'error'> {
  try {
    return (await fn()) ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

function signingKeyBody(k: EbaySigningKeyStatus) {
  const slot = (s: EbaySigningKeyStatus['current']) =>
    s === null ? null : { set_at: s.setAt.toISOString(), expires_at: s.expiresAt.toISOString() };
  return {
    state: k.request?.state ?? ('none' as const),
    requested_at: iso(k.request?.at ?? null),
    error_code: k.request?.errorCode ?? null,
    current: slot(k.current),
    next: slot(k.next),
  };
}

const AUDIT_ACTION: Readonly<Record<WorkspaceStatus, string>> = {
  suspended: 'workspace.suspended',
  active: 'workspace.reactivated',
  archived: 'workspace.archived',
};

export function platformHandlers(
  options: PlatformOptions | undefined,
): Handlers<typeof platformRoutes> {
  if (options === undefined) {
    return {
      listConsoleWorkspaces: unavailable,
      suspendWorkspace: unavailable,
      reactivateWorkspace: unavailable,
      archiveWorkspace: unavailable,
      setWorkspaceModules: unavailable,
      getPlatformFlags: unavailable,
      setPlatformFlags: unavailable,
      getQueueOverview: unavailable,
      listDeadLetters: unavailable,
      redriveDeadLetter: unavailable,
      listApiUsage: unavailable,
      listCredentialExpiry: unavailable,
      getPlatformHealth: unavailable,
      getIncidentBanner: unavailable,
      setIncidentBanner: unavailable,
      clearIncidentBanner: unavailable,
      listAppSecrets: unavailable,
      setAppSecret: unavailable,
      promoteAppSecret: unavailable,
      getEbaySigningKey: unavailable,
      requestEbaySigningKey: unavailable,
      getMaintenance: unavailable,
      setMaintenance: unavailable,
      getLiveApiUsage: unavailable,
      getEbayTermination: unavailable,
      startEbayTermination: unavailable,
      getEbayTerminationCertificate: unavailable,
      listPlatformAudit: unavailable,
    };
  }
  const p: PlatformOptions = options;
  const now = p.now ?? (() => new Date());
  const needSecrets = () => {
    if (p.secrets === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return p.secrets;
  };
  const needSigningKey = () => {
    if (p.signingKey === undefined)
      throw new ApiError({ status: 503, code: 'service_unavailable' });
    return p.signingKey;
  };
  const needJobs = () => {
    if (p.jobs === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return p.jobs;
  };

  /**
   * One status move in the workspace's own transaction: the status, the workspace's audit row,
   * the console's audit row and, for an archive, the closure job commit together or not at all.
   */
  async function move(
    userId: string,
    workspaceId: string,
    to: WorkspaceStatus,
    ip: string,
  ): Promise<{ status: 202; body: { id: string; status: WorkspaceStatus } }> {
    const at = now();
    const result = await p.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
      const outcome = await p.console.setWorkspaceStatus(userId, workspaceId, to, at, ctx);
      if (outcome.outcome !== 'ok') return outcome;
      await p.audit.record(ctx, {
        action: 'workspace.status_changed',
        actor: { kind: 'platform', userId },
        entityId: workspaceId,
        before: { status: outcome.previous },
        after: { status: to },
        ip,
      });
      await p.console.audit(
        userId,
        { action: AUDIT_ACTION[to], workspaceId, params: { from: outcome.previous }, ip },
        at,
        ctx,
      );
      if (to === 'archived') {
        // DEL-1: the closure runs in the worker (deletion, memberships, terms), once per workspace.
        await p.queue.send(workspaceCloseJob, {
          ctx,
          idempotencyKey: `closure:${workspaceId}`,
          payload: {},
        });
      }
      return outcome;
    });
    if (result.outcome === 'not_found') throw notFound();
    if (result.outcome === 'conflict') {
      throw conflict(
        result.previous === 'archived'
          ? 'The workspace is archived; archiving is final'
          : `The workspace is ${result.previous}`,
      );
    }
    p.logger.info(
      { event: 'workspace.status_changed', workspaceId, userId, status: to },
      'workspace status changed',
    );
    return { status: 202, body: { id: workspaceId, status: to } };
  }

  return {
    listConsoleWorkspaces: async ({ platform }) => {
      const rows = await p.console.workspaces(platform.userId, now());
      return {
        status: 200,
        body: {
          items: rows.map((w) => ({
            id: w.id,
            name: w.name,
            status: w.status,
            status_changed_at: iso(w.statusChangedAt),
            created_at: w.createdAt.toISOString(),
            modules: w.modules,
            counts: {
              users: w.users,
              channel_accounts: w.channelAccounts,
              companies: w.companies,
              open_invites: w.openInvites,
              // Orders arrive in M10; until then there is nothing to count.
              orders_per_day: null,
            },
          })),
        },
      };
    },

    suspendWorkspace: ({ platform, params, request }) =>
      move(platform.userId, params.workspaceId, 'suspended', request.ip),
    reactivateWorkspace: ({ platform, params, request }) =>
      move(platform.userId, params.workspaceId, 'active', request.ip),
    archiveWorkspace: ({ platform, params, request }) =>
      move(platform.userId, params.workspaceId, 'archived', request.ip),

    setWorkspaceModules: async ({ platform, params, body, request }) => {
      const at = now();
      const before = (await p.console.workspaces(platform.userId, at)).find(
        (w) => w.id === params.workspaceId,
      )?.modules;
      const outcome = await p.tenancy.runWorkspace(
        { workspaceId: params.workspaceId },
        async (ctx) => {
          for (const module of MODULE_TOGGLES) {
            const enabled = body[module];
            if (enabled === undefined) continue;
            const result = await p.console.setModule(
              platform.userId,
              params.workspaceId,
              module,
              enabled,
              ctx,
            );
            if (result !== 'ok') return result;
            await p.audit.record(ctx, {
              action: 'workspace.module_changed',
              actor: { kind: 'platform', userId: platform.userId },
              entityId: params.workspaceId,
              // The module on one side only: the log keeps what differs, so on both it would be lost.
              before: { enabled: before?.[module] },
              after: { module, enabled },
              ip: request.ip,
            });
            await p.console.audit(
              platform.userId,
              {
                action: 'workspace.module_changed',
                workspaceId: params.workspaceId,
                params: { module, enabled },
                ip: request.ip,
              },
              at,
              ctx,
            );
          }
          return 'ok' as const;
        },
      );
      if (outcome === 'not_found') throw notFound();
      if (outcome === 'archived') throw conflict('The workspace is archived');
      const row = (await p.console.workspaces(platform.userId, at)).find(
        (w) => w.id === params.workspaceId,
      );
      if (row === undefined) throw notFound();
      return { status: 200, body: row.modules };
    },

    getPlatformFlags: async ({ platform }) => {
      const flags = await p.console.flags(platform.userId);
      return {
        status: 200,
        body: { public_signup: flags.publicSignup, updated_at: iso(flags.updatedAt) },
      };
    },

    setPlatformFlags: async ({ platform, body, request }) => {
      const at = now();
      await p.console.setPublicSignup(platform.userId, body.public_signup, at, {
        action: 'platform.flag_changed',
        params: { flag: 'public_signup', enabled: body.public_signup },
        ip: request.ip,
      });
      const flags = await p.console.flags(platform.userId);
      return {
        status: 200,
        body: { public_signup: flags.publicSignup, updated_at: iso(flags.updatedAt) },
      };
    },

    getQueueOverview: async () => {
      const rows = await needJobs().overview();
      return {
        status: 200,
        body: {
          items: rows.map((q) => ({
            type: q.type,
            queued: q.queued,
            active: q.active,
            failed: q.failed,
            dead_letter: q.deadLetter,
          })),
        },
      };
    },

    listDeadLetters: async ({ platform, query }) => {
      const dead = await needJobs().deadLetters(query.limit);
      const keys = dead.flatMap((d) =>
        d.workspaceId === null || d.idempotencyKey === null
          ? []
          : [{ workspaceId: d.workspaceId, type: d.type, idempotencyKey: d.idempotencyKey }],
      );
      const records = new Map(
        (await p.console.jobRecords(platform.userId, keys)).map((r) => [
          `${r.workspaceId}|${r.type}|${r.idempotencyKey}`,
          r,
        ]),
      );
      return {
        status: 200,
        body: {
          items: dead.map((d) => {
            const r = records.get(`${d.workspaceId ?? ''}|${d.type}|${d.idempotencyKey ?? ''}`);
            return {
              id: d.id,
              type: d.type,
              workspace_id: d.workspaceId,
              attempt: r?.attempt ?? null,
              error_code: r?.errorCode ?? null,
              dead_lettered_at: d.deadLetteredAt.toISOString(),
            };
          }),
        },
      };
    },

    redriveDeadLetter: async ({ platform, params, request }) => {
      const result = await needJobs().redrive(params.type, params.id);
      if (result.outcome === 'not_found') throw notFound();
      await p.console.audit(
        platform.userId,
        {
          action: 'job.redriven',
          workspaceId: result.workspaceId,
          params: { type: params.type, job_id: params.id },
          ip: request.ip,
        },
        now(),
      );
      return { status: 202, body: { id: params.id } };
    },

    listApiUsage: async ({ platform, query }) => {
      const today = now();
      const to = query.to ?? utcDay(today);
      const from = query.from ?? utcDay(new Date(today.getTime() - 6 * DAY_MS));
      const span = (Date.parse(to) - Date.parse(from)) / DAY_MS;
      if (span < 0 || span >= MAX_USAGE_DAYS) {
        throw new ApiError({
          status: 400,
          code: 'validation_failed',
          detail: `Ask for 1 to ${String(MAX_USAGE_DAYS)} days, from before to`,
          errors: [{ location: 'query', path: 'from', message: 'Out of range' }],
        });
      }
      const rows = await p.console.apiUsage(platform.userId, from, to);
      return {
        status: 200,
        body: {
          items: rows.map((r) => ({
            workspace_id: r.workspaceId,
            channel_account_id: r.channelAccountId,
            provider: r.provider,
            api: r.api,
            day: r.day,
            calls: r.calls,
            cap: r.cap,
          })),
        },
      };
    },

    listCredentialExpiry: async ({ platform, query }) => {
      const until = new Date(now().getTime() + query.within_days * DAY_MS);
      const rows = await p.console.credentialExpiry(platform.userId, until);
      const items: {
        workspace_id: string | null;
        channel_account_id: string | null;
        kind: string;
        slot: 'current' | 'next';
        expires_at: string;
      }[] = rows.map((r) => ({
        workspace_id: r.workspaceId,
        channel_account_id: r.channelAccountId,
        kind: r.kind,
        slot: r.slot,
        expires_at: r.expiresAt.toISOString(),
      }));
      // AMZ-10: Amazon's LWA client secret lasts 180 days from when it was set (PLAT-2 calendar).
      if (p.secrets !== undefined) {
        const lwa = (await p.secrets.list(platform.userId)).find(
          (s) => s.name === 'amazon.lwa_client_secret',
        );
        for (const slot of ['current', 'next'] as const) {
          const set = lwa?.[slot];
          if (set == null) continue;
          const expires = new Date(set.setAt.getTime() + LWA_SECRET_LIFETIME_DAYS * DAY_MS);
          if (expires > until) continue;
          items.push({
            workspace_id: null,
            channel_account_id: null,
            kind: 'amazon.lwa_client_secret',
            slot,
            expires_at: expires.toISOString(),
          });
        }
      }
      // ADR-108 (5): eBay gives its signing key's own end (3 years).
      if (p.signingKey !== undefined) {
        const key = await p.signingKey.status(platform.userId);
        for (const slot of ['current', 'next'] as const) {
          const expires = key[slot]?.expiresAt;
          if (expires === undefined || expires > until) continue;
          items.push({
            workspace_id: null,
            channel_account_id: null,
            kind: 'ebay.signing_key',
            slot,
            expires_at: expires.toISOString(),
          });
        }
      }
      items.sort((a, b) => a.expires_at.localeCompare(b.expires_at));
      return { status: 200, body: { items } };
    },

    getPlatformHealth: async () => {
      const [dbMain, piiVault, heartbeat, queues] = await Promise.all([
        check(p.checks.dbMain),
        check(p.checks.dbPii),
        p.jobs?.lastHeartbeat().catch(() => null) ?? Promise.resolve(null),
        p.jobs?.overview().catch(() => []) ?? Promise.resolve([]),
      ]);
      const worker =
        heartbeat !== null && now().getTime() - heartbeat.getTime() < WORKER_HEARTBEAT_MAX_AGE_MS
          ? 'ok'
          : 'error';
      const healthy = dbMain === 'ok' && piiVault === 'ok' && worker === 'ok';
      return {
        status: 200,
        body: {
          status: healthy ? 'ok' : 'degraded',
          services: { web: 'ok', db_main: dbMain, pii_vault: piiVault, worker },
          worker_heartbeat_at: iso(heartbeat),
          queue: {
            queued: queues.reduce((n, q) => n + q.queued, 0),
            dead_letter: queues.reduce((n, q) => n + q.deadLetter, 0),
          },
          version: p.version,
        },
      };
    },

    getIncidentBanner: async () => {
      const banner = await p.console.incidentBanner();
      return {
        status: 200,
        body: {
          incident:
            banner === null
              ? null
              : {
                  message: banner.message,
                  severity: banner.severity,
                  set_at: banner.setAt.toISOString(),
                },
        },
      };
    },

    setIncidentBanner: async ({ platform, body, request }) => {
      const at = now();
      // The text is the operator's own; the audit keeps its length and severity, not the words.
      await p.console.setIncidentBanner(
        platform.userId,
        { message: body.message, severity: body.severity },
        at,
        {
          action: 'platform.incident_set',
          params: { severity: body.severity, length: body.message.length },
          ip: request.ip,
        },
      );
      return {
        status: 200,
        body: {
          incident: { message: body.message, severity: body.severity, set_at: at.toISOString() },
        },
      };
    },

    clearIncidentBanner: async ({ platform, request }) => {
      const at = now();
      await p.console.setIncidentBanner(platform.userId, null, at, {
        action: 'platform.incident_cleared',
        ip: request.ip,
      });
      return { status: 204, body: null };
    },

    listAppSecrets: async ({ platform }) => {
      const rows = await needSecrets().list(platform.userId);
      return {
        status: 200,
        body: {
          items: rows.map((r) => ({
            name: r.name,
            current: r.current === null ? null : { set_at: r.current.setAt.toISOString() },
            next: r.next === null ? null : { set_at: r.next.setAt.toISOString() },
          })),
        },
      };
    },

    setAppSecret: async ({ platform, params, body, request }) => {
      // Write-only (PLAT-4): the value goes straight into a Secret and is never echoed or logged.
      await needSecrets().set(
        platform.userId,
        params.name,
        params.slot,
        new Secret(body.value),
        now(),
        request.ip,
      );
      p.logger.info(
        { event: 'app_secret.set', userId: platform.userId, name: params.name, slot: params.slot },
        'app secret set',
      );
      return { status: 204, body: null };
    },

    promoteAppSecret: async ({ platform, params, request }) => {
      const promoted = await needSecrets().promote(platform.userId, params.name, now(), request.ip);
      if (!promoted) throw conflict('There is no next value to promote');
      p.logger.info(
        { event: 'app_secret.promoted', userId: platform.userId, name: params.name },
        'app secret promoted',
      );
      return { status: 204, body: null };
    },

    getEbaySigningKey: async ({ platform }) => ({
      status: 200,
      body: { signing_key: signingKeyBody(await needSigningKey().status(platform.userId)) },
    }),

    requestEbaySigningKey: async ({ platform, request }) => {
      const keys = needSigningKey();
      const id = randomUUID();
      if (!(await keys.request(platform.userId, id, now(), request.ip))) {
        throw conflict('A signing key is being made already');
      }
      p.logger.info(
        { event: 'ebay_signing_key.requested', userId: platform.userId, requestId: id },
        'eBay signing key requested',
      );
      return {
        status: 202,
        body: { signing_key: signingKeyBody(await keys.status(platform.userId)) },
      };
    },

    getMaintenance: async ({ platform }) => {
      const m = await p.console.maintenance(platform.userId);
      return { status: 200, body: { maintenance: m.on, updated_at: iso(m.updatedAt) } };
    },

    setMaintenance: async ({ platform, body, request }) => {
      const before = await p.console.maintenance(platform.userId);
      if (before.on !== body.maintenance) {
        await p.console.setMaintenance(platform.userId, body.maintenance, now(), {
          action: 'platform.maintenance_changed',
          params: { enabled: body.maintenance },
          ip: request.ip,
        });
        if (!body.maintenance && p.outbound !== undefined) {
          // Each workspace's held writes go now, in that workspace's own transaction; the
          // operator is never the user of a tenant transaction (F-M04h-01).
          const outbound = p.outbound;
          for (const workspaceId of await outbound.maintenanceWorkspaces()) {
            await p.tenancy.runWorkspace({ workspaceId }, (ctx) => outbound.resume(ctx));
          }
        }
      }
      const after = await p.console.maintenance(platform.userId);
      return { status: 200, body: { maintenance: after.on, updated_at: iso(after.updatedAt) } };
    },

    getLiveApiUsage: async ({ platform }) => {
      const at = now();
      // Each provider's own today (eBay: US Pacific); yesterday in UTC covers them all.
      const from = utcDay(new Date(at.getTime() - DAY_MS));
      const today = new Map(PROVIDERS.map((provider) => [provider, providerDay(provider, at)]));
      const rows = (await p.console.liveUsage(platform.userId, from)).filter(
        (r) => today.get(r.provider as (typeof PROVIDERS)[number]) === r.day,
      );
      const limits = await p.console.ebayRateLimits(platform.userId);
      const budget = (await p.console.ebayBudget(platform.userId, from)).filter(
        (b) => b.day === providerDay('ebay', at),
      );
      return {
        status: 200,
        body: {
          ebay_budget: budget.map((b) => ({
            api: b.api,
            day: b.day,
            calls: b.calls,
            cap: b.cap,
            non_urgent_limit: Math.floor((b.cap * 80) / 100),
            hard_limit: Math.floor((b.cap * 95) / 100),
          })),
          // EBAY-8: eBay's own figures as the hourly read left them.
          ebay_rate_limits: limits.map((l) => ({
            channel_account_id: l.channelAccountId,
            api_context: l.apiContext,
            api_name: l.apiName,
            resource: l.resource,
            limit: l.limit,
            remaining: l.remaining,
            reset_at: l.resetAt.toISOString(),
            time_window_s: l.timeWindowS,
            read_at: l.readAt.toISOString(),
          })),
          items: rows.map((r) => ({
            workspace_id: r.workspaceId,
            channel_account_id: r.channelAccountId,
            provider: r.provider,
            api: r.api,
            day: r.day,
            calls: r.calls,
            cap: r.cap,
            updated_at: r.updatedAt.toISOString(),
          })),
        },
      };
    },
    // T-1503 (EBAY-11, DEL-1 6, DEL-3, ADR-097 2): the eBay termination.
    getEbayTermination: async ({ platform }) => {
      const t = await p.console.ebayTermination(platform.userId);
      return { status: 200, body: { termination: t === undefined ? null : terminationBody(t) } };
    },

    startEbayTermination: async ({ platform, request }) => {
      const id = randomUUID();
      const started = await p.console.startEbayTermination(platform.userId, id, now(), {
        action: 'platform.ebay_termination_started',
        params: { termination_id: id },
        ip: request.ip,
      });
      if (!started) throw conflict('The eBay termination was already started');
      // One job per workspace: each queues its eBay accounts' deletions (the worker's hourly
      // watch queues any the start missed again, under the same key).
      for (const w of await p.console.workspaces(platform.userId, now())) {
        await p.tenancy.runWorkspace({ workspaceId: w.id }, (ctx) =>
          p.queue.send(ebayTerminateJob, {
            ctx,
            idempotencyKey: `ebay.terminate:${id}:${w.id}`,
            payload: { termination_id: id },
          }),
        );
      }
      p.logger.info(
        { event: 'ebay.termination_started', userId: platform.userId, terminationId: id },
        'eBay termination started',
      );
      const t = await p.console.ebayTermination(platform.userId);
      if (t === undefined) throw new ApiError({ status: 500, code: 'internal_error' });
      return { status: 202, body: { termination: terminationBody(t) } };
    },

    getEbayTerminationCertificate: async ({ platform }) => {
      const t = await p.console.ebayTermination(platform.userId);
      if (t === undefined) throw notFound();
      if (t.completedAt === null) throw conflict('The eBay termination has not completed yet');
      const lines = await p.console.ebayTerminationLines(platform.userId);
      const text = Buffer.from(terminationCertificate(t, lines), 'utf8');
      return {
        status: 200,
        body: {
          stream: Readable.from([text]),
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: text.length,
        },
      };
    },

    // T-2101 (PLAT-2, PLAT-3): the days are London's, so each starts at London's own midnight.
    listPlatformAudit: async ({ platform, query }) => {
      const filter = {
        from: query.from === undefined ? undefined : londonInstant(query.from, '00:00'),
        to: query.to === undefined ? undefined : londonInstant(addDays(query.to, 1), '00:00'),
        workspaceId: query.workspace_id,
        userId: query.user_id,
        action: query.action,
        result: query.result,
      };
      const rows = await p.console.auditEvents(platform.userId, filter, {
        offset: pageOffset(query),
        limit: query.limit,
      });
      return {
        status: 200,
        body: await pageResult({
          items: rows.map((e) => ({
            id: e.id,
            at: e.occurredAt.toISOString(),
            result: e.result,
            action: e.action,
            user_id: e.userId,
            workspace: e.workspaceId === null ? null : { id: e.workspaceId, name: e.workspaceName },
            details: e.details,
          })),
          page: query.page,
          limit: query.limit,
          countUpTo: (n) => p.console.countAuditEvents(platform.userId, filter, n),
        }),
      };
    },
  };
}

function terminationBody(t: EbayTermination) {
  return {
    id: t.id,
    started_at: t.startedAt.toISOString(),
    deadline_at: t.deadlineAt.toISOString(),
    completed_at: iso(t.completedAt),
    accounts_total: t.accountsTotal,
    accounts_done: t.accountsDone,
    records_deleted: t.recordsDeleted,
  };
}

/**
 * DEL-3: the termination's certificate, account by account, in the words of the account's own (PRD
 * 7.3). IDs, times and counts only, never a deleted value.
 */
function terminationCertificate(
  t: EbayTermination,
  lines: Awaited<ReturnType<PlatformConsole['ebayTerminationLines']>>,
): string {
  const out = [
    'OmniBridge: eBay termination deletion certificate (EBAY-11, DEL-1, DEL-3)',
    `Termination: ${t.id}`,
    `Started: ${t.startedAt.toISOString()}`,
    `Deadline: ${t.deadlineAt.toISOString()}`,
    `Completed: ${iso(t.completedAt) ?? 'not yet'}`,
    `eBay accounts: ${String(t.accountsTotal)}`,
    `Buyer records deleted: ${String(t.recordsDeleted)}`,
    ...lines.flatMap((l) => [
      '',
      '----',
      `Workspace: ${l.workspaceId}`,
      `Channel account: ${l.channelAccountId} (ebay)`,
      `Buyer records deleted for this account: ${String(l.recordsDeleted)}`,
      `Deletion run: ${l.runId ?? 'none'}, finished ${iso(l.finishedAt) ?? 'not yet'}`,
      ...(l.mainDb === null ? [] : mainDbLines(l.mainDb, 'ebay')),
    ]),
  ];
  return `${out.join('\n')}\n`;
}
