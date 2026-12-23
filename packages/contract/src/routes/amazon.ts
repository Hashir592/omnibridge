import { z } from 'zod';
import { defineRoute } from '../route.ts';

/*
 * M18 Amazon core (T-1801, ADR-104): connecting a seller (AMZ-5, AMZ-6), one account's Amazon
 * details with its warning and deletion dates (AMZ-8, AMZ-12, AMZ-13), and the console's view of
 * the Amazon app (AMZ-2, AMZ-10). Re-authorising an account is `startAuthorisation`, disconnecting
 * it is `disconnectAccount`, and its certificate is `getDeletionCertificate` (DEL-3).
 */

const At = z.iso.datetime();

const connectionsTab = {
  auth: 'session',
  tab: 'connections',
  adminOnly: true,
  companyScoped: true,
} as const;

/** Amazon sends the browser here; our session cookie does not come with it (SameSite=Strict). */
const amazonReturn = {
  auth: 'public',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
} as const;

/**
 * AMZ-6 (1): starts connecting a new Amazon seller under a company. Answers the consent page to
 * send the browser to, and sets a short-lived cookie that ties the return to this browser. The
 * account appears only once Amazon has sent the seller back; giving up leaves nothing behind.
 * 409 `amazon_auth_limit` when all of Amazon's authorisations for the app are used (AMZ-2); 409
 * `not_set_up` while OmniBridge's own Amazon keys are not saved.
 */
export const connectAmazon = defineRoute({
  id: 'connectAmazon',
  method: 'POST',
  path: '/connections/amazon',
  summary: 'Start connecting an Amazon seller account',
  body: z
    .object({ company_id: z.uuid(), display_name: z.string().trim().min(1).max(100) })
    .strict(),
  responses: { 200: z.object({ redirect_url: z.url() }).meta({ id: 'AmazonConnectStart' }) },
  ...connectionsTab,
});

/** Why an account's Amazon data is due to be deleted (AMZ-13). */
export const AmazonDeletionCauseSchema = z
  .enum(['revoked', 'disconnected'])
  .meta({ id: 'AmazonDeletionCause' });

export const AmazonConnectionSchema = z
  .object({
    /**
     * Amazon's public ID of the seller. One seller belongs to one workspace (AMZ-7). Null once the
     * account's data is deleted, or when the first call showed that the seller was another one.
     */
    selling_partner_id: z.string().nullable(),
    /** When the seller last authorised OmniBridge. */
    authorised_at: At,
    /** AMZ-12: 330 days after that, when the warning to re-authorise goes out. */
    reauthorise_by: At,
    /** AMZ-8: until when the token from before the last re-authorisation is kept, unused. */
    previous_token_until: At.nullable(),
    /**
     * AMZ-6 (6): when the first call confirmed that the seller sells on Amazon UK. Null until then;
     * with `last_error.code` `amazon.no_uk_marketplace` on the connection, it found that they do not.
     */
    uk_confirmed_at: At.nullable(),
    /**
     * AMZ-13: the running deletion clock, or null. Re-authorising before `delete_at` stops it.
     * Warnings go out on days 1, 5 and 9; on day 10 all data from this account is deleted, except
     * what the law keeps, with no buyer details in it.
     */
    deletion: z
      .object({
        cause: AmazonDeletionCauseSchema,
        started_at: At,
        delete_at: At,
        /** Set once the deletion has run; from then on there is nothing to stop. */
        deleted_at: At.nullable(),
      })
      .nullable(),
  })
  .meta({ id: 'AmazonConnection' });

/** One Amazon account's own details. 404 for any other account, and before it was authorised. */
export const getAmazonConnection = defineRoute({
  id: 'getAmazonConnection',
  method: 'GET',
  path: '/connections/:accountId/amazon',
  summary: "An Amazon account's authorisation, warning and deletion dates",
  params: z.object({ accountId: z.uuid() }),
  responses: { 200: AmazonConnectionSchema },
  ...connectionsTab,
});

/**
 * AMZ-5, AMZ-6 (3): the app's Login URI. Amazon may call it before the Redirect URI. It sends the
 * browser back to Amazon with our state, or to /connections with `error=start_in_app` when no
 * connection was started in this browser. `Referrer-Policy: no-referrer`.
 */
export const amazonConnectLogin = defineRoute({
  id: 'amazonConnectLogin',
  method: 'GET',
  path: '/connect/amazon/login',
  summary: 'Amazon login URI',
  query: z.object({
    amazon_callback_uri: z.url().max(2048),
    amazon_state: z.string().min(1).max(2048),
    selling_partner_id: z.string().min(1).max(64).optional(),
    version: z.string().min(1).max(16).optional(),
  }),
  responses: { 303: z.null() },
  ...amazonReturn,
});

/**
 * AMZ-5, AMZ-6 (4, 5): the app's Redirect URI. The state must be live, unused and from this
 * browser; then the code is exchanged and the browser goes on to /connections with `connected` or
 * `error` (OAUTH_RETURN_ERRORS). `Referrer-Policy: no-referrer`.
 */
export const amazonConnectCallback = defineRoute({
  id: 'amazonConnectCallback',
  method: 'GET',
  path: '/connect/amazon/callback',
  summary: 'Amazon redirect URI',
  query: z.object({
    // Optional, so that a return without one ends on our page with an error, not on a bare 400.
    state: z.string().min(1).max(512).optional(),
    selling_partner_id: z.string().min(1).max(64).optional(),
    spapi_oauth_code: z.string().min(1).max(2048).optional(),
  }),
  responses: { 303: z.null() },
  ...amazonReturn,
});

/** One slot of Amazon's client secret (AMZ-10): dates only, never the value. */
const LwaSecretSlot = z
  .object({
    set_at: At,
    /** 180 days after it was set. */
    expires_at: At,
    /** Days 150, 165 and 173. */
    reminders_at: z.array(At).length(3),
  })
  .nullable();

export const AmazonAppSchema = z
  .object({
    /** AMZ-2: sellers authorised across all workspaces, against Amazon's cap for an unlisted app. */
    authorisations: z.object({
      used: z.number().int().min(0),
      limit: z.number().int().min(1),
      warn_at: z.number().int().min(1),
    }),
    lwa_secret: z.object({ current: LwaSecretSlot, next: LwaSecretSlot }),
  })
  .meta({ id: 'AmazonApp' });

/** PLAT-2: the Amazon app as the console shows it. Counts and dates only (PLAT-3). */
export const getAmazonApp = defineRoute({
  id: 'getAmazonApp',
  method: 'GET',
  path: '/platform/amazon-app',
  summary: 'Amazon authorisations used and client secret dates',
  responses: { 200: AmazonAppSchema },
  auth: 'platform',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

export const amazonRoutes = [
  connectAmazon,
  getAmazonConnection,
  amazonConnectLogin,
  amazonConnectCallback,
  getAmazonApp,
] as const;
