import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  contractRoutes,
  SETUP_STEPS,
  type AuditEvent as AuditEventBody,
  type AuditFilters,
  type Company,
  type CompanyDetail,
  type Health,
  type AnyRoute,
  type JobProgress,
  type ModuleToggle,
  type NewCompanyBody,
} from '@omnibridge/contract';
import {
  ApiError,
  type PlatformActor,
  type SessionActor,
  type TenantContext,
  type TenantRunner,
} from '@omnibridge/core';
import {
  isAuditCursor,
  type AuditCursor,
  type AuditFilter,
  type AuditLog,
  type Company as CompanyRecord,
  type CompanyAddress,
  type CompanyRepository,
  type NewCompany,
  type WorkspaceRepository,
  type WorkspaceSetup,
  type ChannelAccountRepository,
  type DeletionLog,
} from '@omnibridge/db';
import { FileNotReadable, verifyFileLink, type FileStore } from '@omnibridge/files';
import type { Logger } from '@omnibridge/logger';
import fastifyHelmet from '@fastify/helmet';
import Fastify, { type FastifyRequest } from 'fastify';
import { AUDIT_CSV_HEADER, auditCsvRows } from './audit-csv.ts';
import { deletionCertificateText } from './deletion-certificate.ts';
import { authHandlers } from './auth/routes.ts';
import { ebayHandlers, webhookVerifier, type EbayWebhook } from './webhooks/ebay.ts';
import { shippingHandlers, type ShippingOptions } from './shipping.ts';
import { websiteHandlers, websiteVerifier, type WebsiteOptions } from './website.ts';
import { peopleHandlers, type PeopleOptions } from './users.ts';
import { notificationHandlers, type NotificationOptions } from './notifications.ts';
import { catalogueHandlers, type CatalogueOptions } from './catalogue.ts';
import { stockHandlers, type StockOptions } from './stock.ts';
import { ordersHandlers, type OrdersOptions } from './orders.ts';
import { amazonHandlers } from './amazon.ts';
import { amazonHealthHandlers, type AmazonHealthOptions } from './amazon-health.ts';
import { amazonMessageHandlers, type AmazonMessagesOptions } from './amazon-messages.ts';
import { ebayServiceHandlers, type EbayServiceOptions } from './ebay-service.ts';
import { connectionHandlers, type ConnectionOptions } from './connections.ts';
import { platformHandlers, type PlatformOptions } from './platform.ts';
import { privacyHandlers, type PrivacyOptions } from './privacy.ts';
import { financeHandlers, type FinanceOptions } from './finance.ts';
import { financeFigureHandlers, type FinanceFigureOptions } from './finance-figures.ts';
import { financeSourceHandlers, type FinanceSourceOptions } from './finance-sources.ts';
import { forecastHandlers, type ForecastOptions } from './forecast.ts';
import { adsConnectHandlers } from './ads-connect.ts';
import { advertisingHandlers, type AdvertisingOptions } from './advertising.ts';
import { homeHandlers, type HomeOptions } from './home.ts';
import { profitHandlers, type ProfitOptions } from './profit.ts';
import { toolHandlers, type ToolOptions } from './tools.ts';
import type { AuthService } from './auth/service.ts';
import { contractRoutesPlugin, installContract, type Handlers } from './contract.ts';
import type { SpaFiles } from './spa.ts';

export interface HealthChecks {
  /** db-main answers as ob_app. */
  dbMain: () => Promise<boolean>;
  /** pii-vault reports db-pii healthy. web never connects to db-pii itself (invariant 5). */
  dbPii: () => Promise<boolean>;
}

/** Reads a job's progress inside the caller's workspace (packages/db JobRecordRepository). */
export interface JobProgressReader {
  get(
    ctx: TenantContext,
    id: string,
  ): Promise<
    | {
        id: string;
        type: string;
        state: JobProgress['state'];
        attempt: number;
        percent: number;
        result: Record<string, unknown> | null;
        errorCode: string | null;
        createdAt: Date;
        updatedAt: Date;
      }
    | undefined
  >;
}

/** Workspaces and companies, for the platform routes and the company switcher (TEN-2, TEN-5). */
export interface TenantDirectory {
  workspaces: Pick<
    WorkspaceRepository,
    'create' | 'get' | 'groupGraceHours' | 'setGroupGraceHours' | 'setup' | 'setSetupStep'
  >;
  companies: Pick<CompanyRepository, 'create' | 'list' | 'get' | 'update'>;
}

/**
 * The most one audit export may hold (AUD-4); more is a 400 asking for a narrower range. It is
 * read and written page by page, so the bytes cap is what bounds memory (web heap 288 MB).
 */
export const AUDIT_EXPORT_LIMITS = { rows: 100_000, bytes: 16 * 1024 * 1024 } as const;
const AUDIT_EXPORT_PAGE = 1_000;

export interface WebAppOptions {
  logger: Logger;
  version: string;
  checks: HealthChecks;
  /**
   * Proxy addresses or CIDRs whose X-Forwarded-For is believed (Fastify trustProxy). Default:
   * none, so request.ip is the direct peer and cannot be set by a client header.
   */
  trustedProxies?: string;
  /** Job progress for GET /jobs/:id (NFR-4). */
  jobs?: JobProgressReader;
  /** Encrypted files and the file-link HMAC key, for GET /files/:id (NFR-5). */
  files?: { store: FileStore; linkKey: Buffer };
  /** Opens each request's one tenant transaction (TEN-1, invariant 3). */
  tenancy?: TenantRunner;
  directory?: TenantDirectory;
  /** The audit log (AUD-1, AUD-4). */
  audit?: Pick<AuditLog, 'record' | 'list'>;
  /** Deletion certificates (DEL-3, T-0403): the run log and the workspace's channel accounts. */
  deletion?: {
    log: Pick<DeletionLog, 'certificate'>;
    accounts: Pick<ChannelAccountRepository, 'list'>;
  };
  /** Overrides AUDIT_EXPORT_LIMITS; tests only. */
  auditExportLimits?: { rows: number; bytes: number };
  /**
   * Sign-in, MFA and sessions (T-0203). It resolves every auth kind and runs the Origin and CSRF
   * check (SEC-1); it replaces resolveSession and resolvePlatform when given.
   */
  auth?: AuthService;
  /** Tests only: a stand-in session resolver (packages/testkit stubAuth). */
  resolveSession?: (request: FastifyRequest) => SessionActor | undefined;
  /** Tests only: a stand-in platform resolver. */
  resolvePlatform?: (request: FastifyRequest) => PlatformActor | undefined;
  /**
   * The eBay account deletion endpoint (EBAY-2). Without it the challenge answers 503 and a
   * notice 401: nothing is accepted unverified.
   */
  ebay?: EbayWebhook;
  /** Users, invites and the access review (T-0204). Without it those routes answer 503. */
  people?: PeopleOptions;
  /** Erasure and subject access requests (T-0404). Without it those routes answer 503. */
  privacy?: PrivacyOptions;
  /** The notification centre (T-0501). Without it those routes answer 503. */
  notifications?: NotificationOptions;
  /** The platform console (T-0504). Without it those routes answer 503. */
  platform?: PlatformOptions;
  /** Connections and the OAuth connect flow (T-0701); without it they answer 404 / 503. */
  connections?: ConnectionOptions;
  /** The catalogue (T-0801); without it those routes answer 404. */
  catalogue?: CatalogueOptions;
  /** The stock engine (T-0901); without it those routes answer 404. */
  stock?: StockOptions;
  /** Orders (T-1002); without it those routes answer 404. */
  orders?: OrdersOptions;
  /** The website connector (T-1101); without it those routes answer 404. */
  website?: WebsiteOptions;
  /** Shipping, Evri and labels (T-1201); without it those routes answer 404. */
  /** T-1802: Amazon health and feedback. */
  amazonHealth?: AmazonHealthOptions;
  /** Amazon buyer messages (T-1803). Absent: its routes answer 404. */
  amazonMessages?: AmazonMessagesOptions;
  /** T-1502: the eBay messages inbox. Absent: its routes answer 404. */
  ebayService?: EbayServiceOptions;
  shipping?: ShippingOptions;
  /** Finance I (T-1601); without it those routes answer 404. */
  finance?: FinanceOptions;
  financeSources?: FinanceSourceOptions;
  /** Finance II, the figures (T-1702). Off without it. */
  financeFigures?: FinanceFigureOptions;
  /** Sales & Profit (T-2001). Off without it. */
  profit?: ProfitOptions;
  /** Amazon Ads figures and settings (T-1901). */
  advertising?: AdvertisingOptions;
  /** M20 Forecasting and Home (T-2002); without them those routes answer 404. */
  forecast?: ForecastOptions;
  home?: HomeOptions;
  /** Reminders and Notes (T-1401). Off without it. */
  tools?: ToolOptions;
  /** ADR-059: reads a workspace's module toggles; without it every route behind one answers 404. */
  modules?: Pick<WorkspaceRepository, 'moduleOn'>;
  /** Collect the OpenAPI document; set by the contract generator and tests only. */
  openapi?: boolean;
  /** The built SPA, served for every page path (ADR-060). */
  spa?: SpaFiles;
}

/**
 * The check of a signed route: the website's own (WEB-2) for its routes, eBay's for the deletion
 * notice (EBAY-2). A route whose check is not configured is refused.
 */
function signedCheck(ebay: EbayWebhook | undefined, website: WebsiteOptions | undefined) {
  const ebayCheck = ebay === undefined ? undefined : webhookVerifier(ebay);
  const websiteCheck = website === undefined ? undefined : websiteVerifier(website);
  return (request: FastifyRequest, route: AnyRoute): Promise<boolean> => {
    const verify = route.module === 'website_connector' ? websiteCheck : ebayCheck;
    // A route whose sender is not set up answers as if no verifier were given at all: 401.
    if (verify === undefined) {
      return Promise.reject(new ApiError({ status: 401, code: 'unauthorized' }));
    }
    return verify(request, route);
  };
}

async function check(fn: () => Promise<boolean>): Promise<Health['db_main']> {
  try {
    return (await fn()) ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

/** TEN-9: the wizard's steps in its order. What exists is done, also when it was skipped before. */
const setupView = (setup: WorkspaceSetup) => {
  const steps = SETUP_STEPS.map((step) => {
    const { done, skipped } = setup[step];
    return {
      step,
      state: done ? ('done' as const) : skipped ? ('skipped' as const) : ('todo' as const),
    };
  });
  return { steps, finished: steps.every((s) => s.state !== 'todo') };
};

const companyView = (c: CompanyRecord): Company => ({
  id: c.id,
  legal_name: c.legalName,
  trading_name: c.tradingName,
  company_number: c.companyNumber,
  vat_number: c.vatNumber,
  vat_period: c.vatPeriod,
  is_fulfilment_provider: c.isFulfilmentProvider,
  is_purchasing_company: c.isPurchasingCompany,
  badge_colour: c.badgeColour,
});

const companyDetail = (c: CompanyRecord): CompanyDetail => ({
  ...companyView(c),
  registered_address: c.registeredAddress,
});

const companyAddress = (a: CompanyDetail['registered_address']): CompanyAddress => ({
  line1: a.line1,
  city: a.city,
  postcode: a.postcode,
  ...(a.line2 === undefined ? {} : { line2: a.line2 }),
  ...(a.country === undefined ? {} : { country: a.country }),
});

/** What an admin writes about a company, as the audit log names it (AUD-1). */
const auditedCompany = (c: NewCompany) => {
  const { line1, line2, city, postcode, country = 'GB' } = c.registeredAddress;
  return {
    legal_name: c.legalName,
    trading_name: c.tradingName,
    company_number: c.companyNumber ?? null,
    vat_number: c.vatNumber ?? null,
    registered_office: [line1, ...(line2 === undefined ? [] : [line2]), city, postcode, country],
    ...(c.badgeColour === undefined ? {} : { badge_colour: c.badgeColour }),
  };
};

const newCompany = (body: NewCompanyBody): NewCompany => ({
  legalName: body.legal_name,
  tradingName: body.trading_name,
  companyNumber: body.company_number ?? null,
  vatNumber: body.vat_number ?? null,
  registeredAddress: companyAddress(body.registered_address),
  ...(body.vat_period === undefined ? {} : { vatPeriod: body.vat_period }),
  ...(body.is_fulfilment_provider === undefined
    ? {}
    : { isFulfilmentProvider: body.is_fulfilment_provider }),
  ...(body.is_purchasing_company === undefined
    ? {}
    : { isPurchasingCompany: body.is_purchasing_company }),
  ...(body.badge_colour === undefined ? {} : { badgeColour: body.badge_colour }),
});

export function buildWebApp({
  logger,
  version,
  checks,
  trustedProxies,
  openapi,
  spa,
  jobs,
  files,
  tenancy,
  directory,
  audit,
  auditExportLimits,
  deletion,
  auth,
  resolveSession,
  resolvePlatform,
  ebay,
  people,
  privacy,
  notifications,
  platform,
  connections,
  catalogue,
  stock,
  orders,
  website,
  amazonHealth,
  amazonMessages,
  ebayService,
  shipping,
  finance,
  financeSources,
  financeFigures,
  profit,
  advertising,
  forecast,
  home,
  tools,
  modules,
}: WebAppOptions) {
  const app = Fastify({ loggerInstance: logger, trustProxy: trustedProxies ?? false });
  installContract(app, { openapi: openapi ?? false, ...(spa === undefined ? {} : { spa }) });
  // Baseline security headers on every response, errors included (SEC-2). Strict CSP: only our
  // own origin, no inline script or style, no eval, and the app can never be framed.
  void app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true, preload: false },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'deny' },
    crossOriginEmbedderPolicy: false,
  });

  // AMZ-5, ADS-2: Amazon's login and return pages send no referrer, whatever they answer.
  app.addHook('onRequest', (request, reply, done) => {
    if (/^\/connect\/amazon(?:-ads)?\//.test(request.url)) {
      void reply.header('referrer-policy', 'no-referrer');
    }
    done();
  });

  function needTenancy(): TenantRunner {
    if (tenancy === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return tenancy;
  }

  function needDirectory(): TenantDirectory {
    if (directory === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return directory;
  }

  /** The platform audit (AUD-1), at the console's own time. */
  function needConsole() {
    if (platform === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return { console: platform.console, at: platform.now?.() ?? new Date() };
  }

  function needAudit(): NonNullable<WebAppOptions['audit']> {
    if (audit === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
    return audit;
  }

  // The last /healthz answer, so a degraded state is logged when it starts, not on every poll.
  let lastHealthy = true;
  const handlers: Handlers<typeof contractRoutes> = {
    ...authHandlers(auth),
    ...ebayHandlers(ebay),
    ...peopleHandlers(people, auth),
    ...privacyHandlers(privacy),
    ...notificationHandlers(notifications),
    ...platformHandlers(platform),
    ...connectionHandlers(connections),
    ...amazonHandlers(
      connections?.amazon === undefined
        ? undefined
        : { ...connections, amazon: connections.amazon },
      platform?.amazonApp,
    ),
    ...amazonHealthHandlers(amazonHealth),
    ...ebayServiceHandlers(ebayService),
    ...amazonMessageHandlers(amazonMessages),
    ...catalogueHandlers(catalogue),
    ...stockHandlers(stock),
    ...ordersHandlers(orders),
    ...websiteHandlers(website),
    ...shippingHandlers(shipping),
    ...financeHandlers(finance),
    ...financeSourceHandlers(financeSources),
    ...financeFigureHandlers(financeFigures),
    ...toolHandlers(tools),
    ...profitHandlers(profit),
    ...forecastHandlers(forecast),
    ...homeHandlers(home),
    ...advertisingHandlers(advertising),
    ...adsConnectHandlers(
      connections?.ads === undefined
        ? undefined
        : {
            ...connections,
            ads: connections.ads,
            moduleOn: (ctx) => modules?.moduleOn(ctx, 'advertising') ?? Promise.resolve(false),
          },
    ),
    getHealth: async () => {
      const [dbMain, dbPii] = await Promise.all([check(checks.dbMain), check(checks.dbPii)]);
      const healthy = dbMain === 'ok' && dbPii === 'ok';
      const body: Health = {
        status: healthy ? 'ok' : 'degraded',
        db_main: dbMain,
        db_pii: dbPii,
        version,
      };
      const changed = healthy !== lastHealthy;
      lastHealthy = healthy;
      if (healthy || !changed) return healthy ? { status: 200, body } : { status: 503, body };
      // R2-01: say which dependency failed, once per change (healthz is polled every few
      // seconds). Names only: no error text, host or credential.
      const failing = Object.entries({ db_main: dbMain, db_pii: dbPii })
        .filter(([, state]) => state !== 'ok')
        .map(([name]) => name);
      logger.warn(
        { event: 'health.degraded', statusCode: 503, db_main: dbMain, db_pii: dbPii },
        `healthz 503: ${failing.join(', ')} failing`,
      );
      return { status: 503, body };
    },
    getJob: async ({ params, tenant }) => {
      if (jobs === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
      const job = await jobs.get(tenant, params.id);
      // Another workspace's job looks exactly like a missing one (RLS hides it).
      if (job === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      const body: JobProgress = {
        id: job.id,
        type: job.type,
        state: job.state,
        attempt: job.attempt,
        percent: job.percent,
        result: job.result,
        error_code: job.errorCode,
        created_at: job.createdAt.toISOString(),
        updated_at: job.updatedAt.toISOString(),
      };
      return { status: 200, body };
    },
    getFile: async ({ params, query, session, tenant }) => {
      if (files === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
      const verdict = verifyFileLink(
        { fileId: params.id, sessionId: session.sessionId, exp: query.exp, sig: query.sig },
        files.linkKey,
      );
      if (verdict !== 'ok') {
        throw new ApiError({
          status: 403,
          code: 'forbidden',
          detail: `The download link is ${verdict}`,
        });
      }
      try {
        const file = await files.store.get(tenant, params.id);
        return {
          status: 200,
          body: {
            stream: file.stream,
            contentType: file.meta.contentType,
            sizeBytes: file.meta.sizeBytes,
          },
        };
      } catch (err) {
        // Missing, another workspace's, or not clean: all look the same from outside.
        if (err instanceof FileNotReadable) throw new ApiError({ status: 404, code: 'not_found' });
        throw err;
      }
    },
    listCompanies: async ({ tenant }) => {
      // RLS returns only the companies in the context's explicit list (invariant 4).
      const items = (await needDirectory().companies.list(tenant)).map(companyView);
      return { status: 200, body: { items } };
    },
    getCompany: async ({ params, tenant }) => {
      const found = await needDirectory().companies.get(tenant, params.companyId);
      // Another workspace's company, or one outside the caller's own, is not there.
      if (found === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: companyDetail(found) };
    },
    updateCompany: async ({ params, body, tenant, session, request }) => {
      const saved = await needDirectory().companies.update(tenant, params.companyId, {
        legalName: body.legal_name,
        tradingName: body.trading_name,
        companyNumber: body.company_number,
        vatNumber: body.vat_number,
        registeredAddress: companyAddress(body.registered_address),
        badgeColour: body.badge_colour,
      });
      if (saved === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      const [before, after] = [auditedCompany(saved.before), auditedCompany(saved.after)];
      // Saving the form as it was is not an edit (AUD-1).
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await needAudit().record(tenant, {
          action: 'company.edited',
          actor: { kind: 'user', userId: session.userId },
          entityId: params.companyId,
          before,
          after,
          ip: request.ip,
        });
      }
      return { status: 200, body: companyDetail(saved.after) };
    },
    addCompany: async ({ body, tenant, session, request }) => {
      const company = newCompany(body);
      const id = await needDirectory().companies.create(tenant, company);
      // In the transaction of the insert. The row itself is out of this request's own company list.
      await needAudit().record(tenant, {
        action: 'company.added',
        actor: { kind: 'user', userId: session.userId },
        entityId: id,
        after: auditedCompany(company),
        ip: request.ip,
      });
      return { status: 201, body: { id } };
    },
    getWorkspaceSettings: async ({ tenant }) => {
      const hours = await needDirectory().workspaces.groupGraceHours(tenant);
      if (hours === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: { group_midnight_grace_hours: hours } };
    },
    putWorkspaceSettings: async ({ body, tenant, session, request }) => {
      const hours = body.group_midnight_grace_hours;
      const before = await needDirectory().workspaces.setGroupGraceHours(tenant, hours);
      if (before === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      // Saving the form as it was is not an edit (AUD-1).
      if (before !== hours) {
        await needAudit().record(tenant, {
          action: 'workspace.settings_changed',
          actor: { kind: 'user', userId: session.userId },
          entityId: tenant.workspaceId,
          before: { group_midnight_grace_hours: before },
          after: { group_midnight_grace_hours: hours },
          ip: request.ip,
        });
      }
      return { status: 200, body: { group_midnight_grace_hours: hours } };
    },
    getWorkspaceSetup: async ({ tenant }) => {
      const setup = await needDirectory().workspaces.setup(tenant, new Date());
      if (setup === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: setupView(setup) };
    },
    putWorkspaceSetupStep: async ({ params, body, tenant, session, request }) => {
      const { workspaces } = needDirectory();
      const { step } = params;
      const changed = await workspaces.setSetupStep(tenant, step, body.skipped);
      // Skipping what is skipped is not an edit (AUD-1).
      if (changed === true) {
        await needAudit().record(tenant, {
          action: 'workspace.setup_step_changed',
          actor: { kind: 'user', userId: session.userId },
          entityId: tenant.workspaceId,
          // The step on one side only: the log keeps what differs, so on both it would be lost.
          before: { skipped: !body.skipped },
          after: { step, skipped: body.skipped },
          ip: request.ip,
        });
      }
      const setup = await workspaces.setup(tenant, new Date());
      if (setup === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: setupView(setup) };
    },
    createWorkspace: async ({ body, platform, request }) => {
      const { workspaces } = needDirectory();
      const { console, at } = needConsole();
      const id = randomUUID();
      // The new workspace's own tenant transaction: RLS lets it insert this id and no other.
      await needTenancy().run({ workspaceId: id, companyIds: [] }, async (ctx) => {
        await workspaces.create(ctx, {
          name: body.name,
          maxChannelAccounts: body.max_channel_accounts ?? null,
          maxUsers: body.max_users ?? null,
        });
        await console.audit(
          platform.userId,
          { action: 'workspace.created', workspaceId: id, ip: request.ip },
          at,
          ctx,
        );
      });
      logger.info(
        { event: 'workspace.created', workspaceId: id, userId: platform.userId },
        'workspace created',
      );
      return { status: 201, body: { id } };
    },
    createCompany: async ({ params, body, platform, request }) => {
      const { workspaces, companies } = needDirectory();
      const { console, at } = needConsole();
      const id = await needTenancy().runWorkspace(
        { workspaceId: params.workspaceId },
        async (ctx) => {
          // An unknown workspace, and one this transaction cannot see, both look missing.
          const workspace = await workspaces.get(ctx);
          if (workspace === undefined) return undefined;
          // An archived workspace is closed for good (PLAT-2).
          if (workspace.status === 'archived') {
            throw new ApiError({
              status: 409,
              code: 'conflict',
              detail: 'The workspace is archived',
            });
          }
          const companyId = await companies.create(ctx, newCompany(body));
          await console.audit(
            platform.userId,
            {
              action: 'company.created',
              workspaceId: params.workspaceId,
              params: { company_id: companyId },
              ip: request.ip,
            },
            at,
            ctx,
          );
          return companyId;
        },
      );
      if (id === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      logger.info(
        {
          event: 'company.created',
          workspaceId: params.workspaceId,
          companyId: id,
          userId: platform.userId,
        },
        'company created',
      );
      return { status: 201, body: { id } };
    },
    listAuditEvents: async ({ query, tenant }) => {
      const page = await needAudit().list(tenant, auditFilter(query), {
        limit: query.limit,
        after: query.cursor === undefined ? undefined : decodeCursor(query.cursor),
      });
      return {
        status: 200,
        body: {
          items: page.items.map(auditBody),
          next_cursor: page.next === null ? null : encodeCursor(page.next),
        },
      };
    },
    getDeletionCertificate: async ({ params, tenant }) => {
      if (deletion === undefined) throw new ApiError({ status: 503, code: 'service_unavailable' });
      const accounts = await deletion.accounts.list(tenant);
      const account = accounts.find((a) => a.id === params.id);
      if (account === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      const cert = await deletion.log.certificate(tenant, account.id);
      const text = Buffer.from(deletionCertificateText(cert, account.provider), 'utf8');
      return {
        status: 200,
        body: {
          stream: Readable.from([text]),
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: text.length,
        },
      };
    },
    exportAuditEvents: async ({ query, session, tenant, request }) => {
      const log = needAudit();
      const limits = auditExportLimits ?? AUDIT_EXPORT_LIMITS;
      const filter = auditFilter(query);
      // Page by page inside the request's transaction, so only one page of rows is held at once.
      const header = Buffer.from(AUDIT_CSV_HEADER, 'utf8');
      const chunks = [header];
      let bytes = header.length;
      let rows = 0;
      let after: AuditCursor | undefined;
      do {
        const page = await log.list(tenant, filter, { limit: AUDIT_EXPORT_PAGE, after });
        const chunk = Buffer.from(auditCsvRows(page.items), 'utf8');
        rows += page.items.length;
        bytes += chunk.length;
        if (rows > limits.rows || bytes > limits.bytes) {
          // The filters ask for too much: a validation problem the caller fixes (ADR-049).
          throw new ApiError({
            status: 400,
            code: 'validation_failed',
            detail: 'Too many audit events match for one export. Narrow the date range.',
            errors: [{ location: 'query', path: 'from', message: 'Narrow the date range' }],
          });
        }
        chunks.push(chunk);
        after = page.next ?? undefined;
      } while (after !== undefined);
      // The export is itself audited (AUD-4), in the same transaction as the read.
      await log.record(tenant, {
        action: 'audit_log.exported',
        actor: { kind: 'user', userId: session.userId },
        after: { ...query, row_count: rows },
        ip: request.ip,
      });
      return {
        status: 200,
        body: {
          stream: Readable.from(chunks),
          contentType: 'text/csv; charset=utf-8',
          sizeBytes: bytes,
        },
      };
    },
  };

  // A contract error rejects app.ready(), so the server never starts (invariant 4).
  // /healthz is polled every few seconds by Docker and the edge; only problems are logged.
  void app.register(
    contractRoutesPlugin(contractRoutes, handlers, {
      logLevels: { getHealth: 'warn' },
      auth: {
        ...(auth === undefined
          ? {
              ...(resolveSession === undefined ? {} : { resolveSession }),
              ...(resolvePlatform === undefined ? {} : { resolvePlatform }),
            }
          : {
              resolveSession: auth.resolveSession,
              resolvePlatform: auth.resolvePlatform,
              resolvePreMfa: auth.resolvePreMfa,
              resolveSignedIn: auth.resolveSignedIn,
              resolveAnySession: auth.resolveAnySession,
              checkRequest: auth.checkRequest,
            }),
        ...(tenancy === undefined ? {} : { tenancy }),
        ...(modules === undefined
          ? {}
          : {
              moduleOn: (tenant: TenantContext, module: ModuleToggle) =>
                modules.moduleOn(tenant, module),
            }),
        ...(ebay === undefined && website === undefined
          ? {}
          : { verifyWebhook: signedCheck(ebay, website) }),
      },
    }),
  );

  return app;
}

/** Contract filters → repository filters; times are parsed to instants. */
function auditFilter(query: AuditFilters): AuditFilter {
  return {
    ...(query.user_id === undefined ? {} : { userId: query.user_id }),
    ...(query.action === undefined ? {} : { action: query.action }),
    ...(query.entity_type === undefined ? {} : { entityType: query.entity_type }),
    ...(query.entity_id === undefined ? {} : { entityId: query.entity_id }),
    ...(query.from === undefined ? {} : { from: new Date(query.from) }),
    ...(query.to === undefined ? {} : { to: new Date(query.to) }),
  };
}

function auditBody(e: Awaited<ReturnType<AuditLog['list']>>['items'][number]): AuditEventBody {
  return {
    id: e.id,
    occurred_at: e.occurredAt.toISOString(),
    actor_kind: e.actorKind,
    user_id: e.userId,
    user_name: e.userName,
    action: e.action,
    entity_type: e.entityType,
    entity_id: e.entityId,
    before: e.before,
    after: e.after,
    reason: e.reason,
    ip: e.ip,
  };
}

/** The list cursor is opaque to clients: the last event's time and id, base64url-encoded. */
function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(`${cursor.at}|${cursor.id}`, 'utf8').toString('base64url');
}

function decodeCursor(text: string): AuditCursor {
  const [at = '', id = '', ...rest] = Buffer.from(text, 'base64url').toString('utf8').split('|');
  const cursor = { at, id };
  if (rest.length > 0 || !isAuditCursor(cursor)) {
    throw new ApiError({ status: 400, code: 'bad_request', detail: 'The cursor is not valid' });
  }
  return cursor;
}
