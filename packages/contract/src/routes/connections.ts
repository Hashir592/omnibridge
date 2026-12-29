import { z } from 'zod';
import { defineRoute } from '../route.ts';

/*
 * M07: the Connections page (INT-4), the kill switch (SAFE-2), the OAuth return (INT-2's one
 * exception) and bulk-write confirmation (SAFE-1). Admins only: Connections is an admin tab.
 */

const connectionsTab = {
  auth: 'session',
  tab: 'connections',
  adminOnly: true,
  companyScoped: true,
} as const;

const At = z.iso.datetime();
const AccountParams = z.object({ accountId: z.uuid() });

/** Every provider an account can belong to: the origin tags minus `manual` (INT-6). */
export const ProviderSchema = z
  .enum(['amazon', 'amazon_ads', 'ebay', 'website', 'evri', 'dpd'])
  .meta({ id: 'Provider' });

/** The providers whose accounts are connected with OAuth (the others take an API key). */
export const OAuthProviderSchema = z.enum(['amazon', 'amazon_ads', 'ebay']).meta({
  id: 'OAuthProvider',
});

/**
 * INT-4. Worked out in this order: disconnected (no active token, or archived), needs_reauth
 * (AMZ-12, EBAY-5), paused (the kill switch), error (the last call failed), active.
 */
export const ConnectionStatusSchema = z
  .enum(['active', 'needs_reauth', 'paused', 'error', 'disconnected'])
  .meta({ id: 'ConnectionStatus' });

/** Calls today against the limit, per API, in the provider's own day (RL-5). */
export const ApiUsageTodaySchema = z
  .object({
    api: z.string(),
    calls: z.number().int().min(0),
    /** Null when the provider sets no daily cap for this API (Amazon and carriers limit by rate). */
    cap: z.number().int().min(0).nullable(),
  })
  .meta({ id: 'ApiUsageToday' });

export const KillSwitchSchema = z
  .object({ paused: z.boolean(), paused_at: At.nullable() })
  .meta({ id: 'KillSwitch' });

/**
 * ADR-123: one eBay shop is one account. `checking`: eBay has not yet said which shop signed in, and
 * until then nothing of the account is read or written. The others say why the last sign-in was
 * refused and deleted: the shop is another account of this workspace (`account_id`, when the caller may
 * see it), it is connected to OmniBridge already (never where, as AMZ-7), or it is not this account's.
 */
export const EbaySignInSchema = z
  .object({
    state: z.enum(['checking', 'already_connected', 'connected_elsewhere', 'other_shop']),
    account_id: z.uuid().nullable(),
  })
  .meta({ id: 'EbaySignIn' });

/** One channel or carrier account as the Connections page lists it (INT-4). */
export const ConnectionSchema = z
  .object({
    id: z.uuid(),
    provider: ProviderSchema,
    display_name: z.string(),
    company_id: z.uuid(),
    status: ConnectionStatusSchema,
    last_success_at: At.nullable(),
    last_token_refresh_at: At.nullable(),
    consecutive_auth_failures: z.number().int().min(0),
    usage_today: z.array(ApiUsageTodaySchema),
    kill_switch: KillSwitchSchema,
    /** Null when there is nothing to say, and for every account that is not eBay's. */
    ebay_sign_in: EbaySignInSchema.nullable(),
  })
  .meta({ id: 'Connection' });

export const ConnectionDetailSchema = ConnectionSchema.extend({
  needs_reauth_at: At.nullable(),
  /** The last failed call: a stable code only, never a provider message or a value. */
  last_error: z.object({ code: z.string(), at: At }).nullable(),
  /** Incremental sync streams (INT-8). */
  streams: z.array(
    z.object({
      stream: z.string(),
      cursor_at: At.nullable(),
      last_success_at: At.nullable(),
    }),
  ),
  /** Stored tokens by kind and slot, with the provider's expiry; never a value (INT-3). */
  credentials: z.array(
    z.object({
      kind: z.string(),
      slot: z.enum(['current', 'next']),
      expires_at: At.nullable(),
    }),
  ),
}).meta({ id: 'ConnectionDetail' });

/** The global maintenance switch as workspace users see it (SAFE-3). */
export const MaintenanceStateSchema = z
  .object({ on: z.boolean(), since: At.nullable() })
  .meta({ id: 'MaintenanceState' });

/** Every account of the companies in scope, with the maintenance switch. */
export const listConnections = defineRoute({
  id: 'listConnections',
  method: 'GET',
  path: '/connections',
  summary: 'Channel and carrier accounts with their health',
  responses: {
    200: z.object({ items: z.array(ConnectionSchema), maintenance: MaintenanceStateSchema }),
  },
  ...connectionsTab,
});

/** SAFE-2, EBAY-10: what every screen that names an account needs to know about it. */
export const AccountStateSchema = z
  .object({
    id: z.uuid(),
    provider: ProviderSchema,
    display_name: z.string(),
    company_id: z.uuid(),
    /** The kill switch: since when its automated writes are paused; null when they are not. */
    paused_at: At.nullable(),
    /** Since when it must sign in again (AMZ-12, EBAY-5); null when it need not. */
    needs_reauth_at: At.nullable(),
    /** When its orders were last read well. Null: never yet, or an account without orders. */
    orders_read_at: At.nullable(),
  })
  .meta({ id: 'AccountState' });

/**
 * SAFE-2, EBAY-10: one read for every signed-in user, whatever tabs they have: the accounts of the
 * companies in scope, carriers and Ads accounts included. A disconnected one is left out.
 */
export const listAccountStates = defineRoute({
  id: 'listAccountStates',
  method: 'GET',
  path: '/account-states',
  summary: 'Paused, sign-in and freshness state of the accounts the caller may see',
  responses: { 200: z.object({ items: z.array(AccountStateSchema) }) },
  auth: 'session',
  tab: 'none',
  adminOnly: false,
  companyScoped: true,
});

export const getConnection = defineRoute({
  id: 'getConnection',
  method: 'GET',
  path: '/connections/:accountId',
  summary: 'One account with usage, sync streams and token expiry',
  params: AccountParams,
  responses: { 200: ConnectionDetailSchema },
  ...connectionsTab,
});

/**
 * Pauses or resumes every automated write to one account: stock, tracking, ads and review
 * requests (SAFE-2). Reads go on. Audited. Resuming sends the paused writes at once.
 */
export const setKillSwitch = defineRoute({
  id: 'setKillSwitch',
  method: 'PUT',
  path: '/connections/:accountId/kill-switch',
  summary: "Pause or resume an account's automated writes",
  params: AccountParams,
  body: z.object({ paused: z.boolean() }).strict(),
  responses: { 200: ConnectionSchema },
  ...connectionsTab,
});

/**
 * Starts the provider's consent flow for an OAuth account: answers the URL to send the browser
 * to, carrying a signed single-use state (10 minutes). 409 for an API-key provider,
 * and 409 `not_set_up` while OmniBridge's own keys for the channel are not saved.
 */
export const startAuthorisation = defineRoute({
  id: 'startAuthorisation',
  method: 'POST',
  path: '/connections/:accountId/authorise',
  summary: 'Start connecting or re-authorising an account',
  params: AccountParams,
  responses: { 200: z.object({ redirect_url: z.url() }).meta({ id: 'AuthorisationStart' }) },
  ...connectionsTab,
});

/**
 * The provider sends the browser back here. Public: the SameSite=Strict session cookie is not
 * sent on that cross-site redirect, so the single-use state names the account and the admin.
 * The code is exchanged for tokens (the one provider call web makes, INT-2), stored encrypted,
 * and the browser goes on to /connections with `connected` or `error` in the query.
 */
/**
 * The `error` the OAuth return puts on /connections (success puts `connected=<account id>`):
 * - access_denied: the seller declined on the provider page, or the provider sent an error;
 * - state_invalid: the link expired (10 minutes), was used already, or is not ours; for eBay also
 *   when the account's data was deleted, so that only a new account can be connected (EBAY-11);
 * - exchange_failed: the provider's token call failed; trying again may work;
 * - forbidden: the user is no longer an admin of that workspace, so nothing was stored;
 * - already_connected: Amazon only: this seller account is already connected to OmniBridge. It says
 *   nothing about where (AMZ-7);
 * - account_mismatch: Amazon only: re-authorised with another seller account than this one;
 * - account_limit: Amazon and eBay: the workspace has all the accounts its plan allows (TEN-10);
 * - module_off: Amazon Ads only: the Advertising module was switched off on the way;
 * - start_in_app: Amazon only: the seller came from Amazon's side; start on the Connections page.
 */
export const OAUTH_RETURN_ERRORS = [
  'access_denied',
  'state_invalid',
  'exchange_failed',
  'forbidden',
  'already_connected',
  'account_mismatch',
  'account_limit',
  'module_off',
  'start_in_app',
] as const;
export type OAuthReturnError = (typeof OAUTH_RETURN_ERRORS)[number];

export const oauthCallback = defineRoute({
  id: 'oauthCallback',
  method: 'GET',
  path: '/oauth/:provider/callback',
  summary: 'OAuth return from a provider',
  params: z.object({ provider: OAuthProviderSchema }),
  query: z.object({
    state: z.string().min(1).max(512),
    /** eBay and Amazon Ads. */
    code: z.string().min(1).max(2048).optional(),
    /** Amazon SP-API's website authorisation workflow. */
    spapi_oauth_code: z.string().min(1).max(2048).optional(),
    selling_partner_id: z.string().min(1).max(64).optional(),
    /** The seller declined, or the provider failed. */
    error: z.string().min(1).max(200).optional(),
  }),
  responses: { 303: z.null() },
  auth: 'public',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/**
 * EBAY-3: the RuName's accept URL. eBay sends the browser here with the code and our state; it
 * does what `oauthCallback` does for eBay, under the same state rules, then 303 to /connections.
 */
export const ebayConnectCallback = defineRoute({
  id: 'ebayConnectCallback',
  method: 'GET',
  path: '/connect/ebay/callback',
  summary: 'eBay consent accepted (RuName accept URL)',
  query: z.object({
    state: z.string().min(1).max(512),
    code: z.string().min(1).max(2048),
    /** eBay adds the code's lifetime in seconds; not used. */
    expires_in: z.string().max(16).optional(),
  }),
  responses: { 303: z.null() },
  auth: 'public',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/**
 * EBAY-3: the RuName's decline URL: the seller said no on eBay's page. Nothing is stored; the
 * browser goes on to /connections with `error=access_denied`. The state is used up when present.
 */
export const ebayConnectDeclined = defineRoute({
  id: 'ebayConnectDeclined',
  method: 'GET',
  path: '/connect/ebay/declined',
  summary: 'eBay consent declined (RuName decline URL)',
  query: z.object({ state: z.string().min(1).max(512).optional() }),
  responses: { 303: z.null() },
  auth: 'public',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/** Writes that reach more than one account at once (SAFE-1). Modules register their handlers. */
export const BulkActionSchema = z
  .enum(['stock_push', 'tracking_resend', 'ads_change'])
  .meta({ id: 'BulkAction' });

const BulkParamValue = z.union([
  z.string().max(200),
  z.number().int(),
  z.boolean(),
  z.array(z.uuid()).max(1000),
]);

export const BulkPreviewSchema = z
  .object({
    /** Single use, 10 minutes, for this user only. */
    token: z.string(),
    expires_at: At,
    action: BulkActionSchema,
    /** Every account the write will reach, by name: the dialog lists each one (SAFE-1). */
    accounts: z.array(
      z.object({
        id: z.uuid(),
        provider: ProviderSchema,
        display_name: z.string(),
        company_id: z.uuid(),
        /** Paused by its kill switch: its writes wait until it is resumed. */
        paused: z.boolean(),
      }),
    ),
  })
  .meta({ id: 'BulkPreview' });

const bulkRoute = {
  auth: 'session',
  // The action's own tab is checked by the handler (stock_push: stock-catalogue, and so on).
  tab: 'none',
  adminOnly: false,
  companyScoped: true,
} as const;

/** Names every account a bulk write would reach, and issues the token that confirms it. */
export const previewBulkWrite = defineRoute({
  id: 'previewBulkWrite',
  method: 'POST',
  path: '/bulk-writes/preview',
  summary: 'Preview a write to several accounts',
  body: z
    .object({
      action: BulkActionSchema,
      channel_account_ids: z.array(z.uuid()).min(2).max(100),
      /** IDs, numbers and flags only, checked by the action's own schema. */
      params: z.record(z.string(), BulkParamValue).optional(),
    })
    .strict(),
  responses: { 200: BulkPreviewSchema },
  ...bulkRoute,
});

/**
 * Runs exactly what the preview named, once. 404 for a token this user's workspace never issued;
 * 409 for one that has expired, was used, belongs to another user, or whose accounts are no
 * longer all in scope.
 */
export const confirmBulkWrite = defineRoute({
  id: 'confirmBulkWrite',
  method: 'POST',
  path: '/bulk-writes/confirm',
  summary: 'Confirm a previewed write to several accounts',
  body: z.object({ token: z.string().min(20).max(200) }).strict(),
  responses: {
    202: z
      .object({
        action: BulkActionSchema,
        account_count: z.number().int().min(2),
        queued: z.number().int().min(0),
      })
      .meta({ id: 'BulkConfirmed' }),
  },
  ...bulkRoute,
});

export const connectionRoutes = [
  listConnections,
  listAccountStates,
  getConnection,
  setKillSwitch,
  startAuthorisation,
  oauthCallback,
  ebayConnectCallback,
  ebayConnectDeclined,
  previewBulkWrite,
  confirmBulkWrite,
] as const;
