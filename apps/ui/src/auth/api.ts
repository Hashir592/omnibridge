/**
 * The auth routes (T-0203, ADR-048) through the typed client: sign in, MFA, password reset and
 * the workspace picker. Every state-changing call carries the CSRF token (SEC-1): the server sets
 * the `__Host-ob_csrf` cookie and the SPA echoes it in `x-csrf-token`.
 */
import { createApiClient, type components, type paths } from '@omnibridge/contract/client';
import type {
  InviteInfo,
  MfaConfirmResult,
  MfaEnrolment,
  MfaResult,
  ResetTokenInfo,
  SignInResult,
  TermsAccepted,
  TermsInfo,
  SessionInfo,
  WorkspaceList,
  Incident,
} from './shapes.ts';

/** A reply as the screens read it: the parsed body (data or problem), status and Retry-After. */
export interface ApiReply<T> {
  ok: boolean;
  status: number;
  body: T | ApiProblem | undefined;
  retryAfter: number | undefined;
}

export interface ApiProblem {
  code: string;
  detail?: string;
  errors?: Array<{ path: string; message: string }>;
}

// The page's own origin: the API is same-origin, and an absolute base also works outside a
// browser (component tests).
// fetch is looked up on each call, not captured here: in browsers that refuse service workers the
// mock-ups replace window.fetch after this module has loaded (mocks/browser.ts).
export const api = createApiClient({
  baseUrl: globalThis.location.origin,
  fetch: (input) => globalThis.fetch(input),
});

// __Host-: Secure, Path=/ and host-only, so a sibling host cannot plant it (S5 hardening 1).
const CSRF_COOKIE = '__Host-ob_csrf';

function csrfToken(): string | undefined {
  for (const part of document.cookie.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === CSRF_COOKIE) return value.join('=');
  }
  return undefined;
}

/** The CSRF header for a state-changing call; asks the server for the cookie first if needed. */
export async function csrfHeaders(): Promise<Record<string, string>> {
  if (csrfToken() === undefined) await api.GET('/auth/csrf');
  const token = csrfToken();
  return token === undefined ? {} : { 'x-csrf-token': token };
}

export async function reply<T>(
  call: Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<ApiReply<T>> {
  const { data, error, response } = await call;
  const retry = Number(response.headers.get('retry-after'));
  return {
    ok: response.ok,
    status: response.status,
    body: (response.ok ? data : error) as T | ApiProblem | undefined,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
  };
}

/** A member or an open invite (T-0204). For an invite, `id` is the invite id. */
export type WorkspaceUser = components['schemas']['WorkspaceUser'];
/** Role and ticks; an admin's tabs and companies are empty, since admins see everything. */
export type UserAccess = components['schemas']['UserAccess'];
export type UserTab = UserAccess['tabs'][number];
export type AccessReview = components['schemas']['AccessReview'];

/** Users of the workspace (T-0204, admin only): members, open invites and access reviews. */
export const usersApi = {
  list: async (): Promise<WorkspaceUser[]> => {
    const r = await reply<WorkspaceUser[]>(api.GET('/users'));
    if (!r.ok) throw new Error(String(r.status));
    return r.body as WorkspaceUser[];
  },
  invite: async (email: string, access: UserAccess) =>
    reply<WorkspaceUser>(
      api.POST('/users/invites', { body: { email, ...access }, headers: await csrfHeaders() }),
    ),
  revokeInvite: async (inviteId: string) =>
    reply<never>(
      api.POST('/users/invites/{inviteId}/revoke', {
        params: { path: { inviteId } },
        headers: await csrfHeaders(),
      }),
    ),
  /** 409 `conflict` when it would demote the last admin (PERM-7). */
  setAccess: async (userId: string, access: UserAccess) =>
    reply<never>(
      api.PUT('/users/{userId}/access', {
        params: { path: { userId } },
        body: access,
        headers: await csrfHeaders(),
      }),
    ),
  /** 409 `conflict` when it would remove the last admin (PERM-7). */
  remove: async (userId: string) =>
    reply<never>(
      api.DELETE('/users/{userId}', { params: { path: { userId } }, headers: await csrfHeaders() }),
    ),
  accessReviews: async (): Promise<AccessReview[]> => {
    const r = await reply<AccessReview[]>(api.GET('/access-reviews'));
    if (!r.ok) throw new Error(String(r.status));
    return r.body as AccessReview[];
  },
  completeReview: async (reviewId: string) =>
    reply<never>(
      api.POST('/access-reviews/{reviewId}/complete', {
        params: { path: { reviewId } },
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- buyer data requests (T-0404 routes, T-0308 screens: DEL-3, DEL-4, DEL-5) ---------- */

export type BuyerIdentifiers = components['schemas']['BuyerIdentifiers'];
export type ErasureRequest = components['schemas']['ErasureRequest'];
export type ErasureRequestCreated = components['schemas']['ErasureRequestCreated'];
export type ErasureMatch = components['schemas']['ErasureMatch'];
export type JobProgress = components['schemas']['JobProgress'];
/** The fixed list of withdraw reasons (ADR-067); no free text, so no buyer detail can get in. */
export type WithdrawReason = NonNullable<ErasureRequest['withdrawReason']>;

/**
 * Hands a downloaded file to the browser's save dialog. The bytes live only in memory for this
 * moment: nothing is written to localStorage, sessionStorage or IndexedDB (T-0308).
 */
export function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // Revoked later: some browsers start the download after click() returns.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

/**
 * Erasure and subject access requests, admin only. The buyer's identifiers go only in request
 * bodies, never in a URL (T-0404).
 */
export const privacyApi = {
  list: async (): Promise<ErasureRequest[]> => {
    const r = await reply<{ items: ErasureRequest[] }>(api.GET('/erasure-requests'));
    if (!r.ok) throw new Error(String(r.status));
    return (r.body as { items: ErasureRequest[] }).items;
  },
  /**
   * DEL-4 step 1: find every record; nothing is deleted yet. 400 when the identifiers do not pin
   * one buyer; 422 `too_many_matches` when they match too much (nothing is stored).
   */
  startErasure: async (identifiers: BuyerIdentifiers) =>
    reply<ErasureRequestCreated>(
      api.POST('/erasure-requests', { body: { identifiers }, headers: await csrfHeaders() }),
    ),
  /** DEL-4 step 2: 202 with the deletion job; 409 `conflict` when already confirmed. */
  confirmErasure: async (id: string) =>
    reply<ErasureRequest>(
      api.POST('/erasure-requests/{id}/confirm', {
        params: { path: { id } },
        headers: await csrfHeaders(),
      }),
    ),
  /** ADR-067: closes an open request without deleting; 409 `conflict` when it is not open. */
  withdrawErasure: async (id: string, reason: WithdrawReason) =>
    reply<ErasureRequest>(
      api.POST('/erasure-requests/{id}/withdraw', {
        params: { path: { id } },
        body: { reason },
        headers: await csrfHeaders(),
      }),
    ),
  /** A-006: runs a failed deletion again; 202 confirmed with a new job, 409 unless failed. */
  retryErasure: async (id: string) =>
    reply<ErasureRequest>(
      api.POST('/erasure-requests/{id}/retry', {
        params: { path: { id } },
        headers: await csrfHeaders(),
      }),
    ),
  job: async (id: string): Promise<JobProgress> => {
    const r = await reply<JobProgress>(api.GET('/jobs/{id}', { params: { path: { id } } }));
    if (!r.ok) throw new Error(String(r.status));
    return r.body as JobProgress;
  },
  /** DEL-5: a JSON file; 422 `validation_failed` when too many records match. */
  exportAccess: async (identifiers: BuyerIdentifiers) =>
    reply<Blob>(
      api.POST('/access-requests/export', {
        body: { identifiers },
        headers: await csrfHeaders(),
        parseAs: 'blob',
      }),
    ),
  /** DEL-3: a text file per channel account. */
  deletionCertificate: (channelAccountId: string) =>
    reply<Blob>(
      api.GET('/channel-accounts/{id}/deletion-certificate', {
        params: { path: { id: channelAccountId } },
        parseAs: 'blob',
      }),
    ),
};

/* ---------- notifications (T-0501, T-0502 routes; T-0312 screens: NTF-1, NTF-4, NTF-5) ---------- */

export type Notification = components['schemas']['Notification'];
export type EmailPreference = components['schemas']['EmailPreference'];
export interface NotificationFilter {
  state?: Notification['state'] | undefined;
  severity?: Notification['severity'] | undefined;
}

/** The bell and the centre. The server shows each user only what their tabs and companies allow. */
export const notificationApi = {
  list: async (filter: NotificationFilter, cursor: string | undefined, limit = 50) => {
    const r = await reply<{ items: Notification[]; next_cursor: string | null }>(
      api.GET('/notifications', {
        params: {
          query: {
            limit,
            ...(cursor === undefined ? {} : { cursor }),
            ...(filter.state === undefined ? {} : { state: filter.state }),
            ...(filter.severity === undefined ? {} : { severity: filter.severity }),
          },
        },
      }),
    );
    if (!r.ok) throw new Error(String(r.status));
    return r.body as { items: Notification[]; next_cursor: string | null };
  },
  unreadCount: async (): Promise<number> => {
    const r = await reply<{ unread: number }>(api.GET('/notifications/unread-count'));
    if (!r.ok) throw new Error(String(r.status));
    return (r.body as { unread: number }).unread;
  },
  /** 404 when it does not exist or this user may not see it. */
  markRead: async (id: string) =>
    reply<{ marked: number }>(
      api.POST('/notifications/{id}/read', {
        params: { path: { id } },
        headers: await csrfHeaders(),
      }),
    ),
  markAllRead: async () =>
    reply<{ marked: number }>(
      api.POST('/notifications/read-all', { headers: await csrfHeaders() }),
    ),
  emailPreferences: async (): Promise<EmailPreference[]> => {
    const r = await reply<{ items: EmailPreference[] }>(
      api.GET('/me/notification-email-preferences'),
    );
    if (!r.ok) throw new Error(String(r.status));
    return (r.body as { items: EmailPreference[] }).items;
  },
  /** NTF-4: the full list back; 400 for a type this user cannot receive or a locked one. */
  setEmailPreference: async (type: string, email: boolean) =>
    reply<{ items: EmailPreference[] }>(
      api.PUT('/me/notification-email-preferences', {
        body: { items: [{ type, email }] },
        headers: await csrfHeaders(),
      }),
    ),
};

export const authApi = {
  signIn: async (email: string, password: string) =>
    reply<SignInResult>(
      api.POST('/auth/sign-in', { body: { email, password }, headers: await csrfHeaders() }),
    ),
  verifyCode: async (code: string) =>
    reply<MfaResult>(
      api.POST('/auth/mfa/verify', { body: { code }, headers: await csrfHeaders() }),
    ),
  recovery: async (code: string) =>
    reply<MfaResult>(
      api.POST('/auth/mfa/recovery', { body: { code }, headers: await csrfHeaders() }),
    ),
  startEnrolment: async () =>
    reply<MfaEnrolment>(api.POST('/auth/mfa/enrolment', { headers: await csrfHeaders() })),
  confirmEnrolment: async (code: string) =>
    reply<MfaConfirmResult>(
      api.POST('/auth/mfa/enrolment/confirm', { body: { code }, headers: await csrfHeaders() }),
    ),
  forgot: async (email: string) =>
    reply<never>(
      api.POST('/auth/password/forgot', { body: { email }, headers: await csrfHeaders() }),
    ),
  resetInfo: (token: string) =>
    reply<ResetTokenInfo>(api.GET('/auth/password/reset/{token}', { params: { path: { token } } })),
  reset: async (token: string, password: string) =>
    reply<never>(
      api.POST('/auth/password/reset', {
        body: { token, password },
        headers: await csrfHeaders(),
      }),
    ),
  /** Where the session is (ADR-062); 401 without one. */
  session: () => reply<SessionInfo>(api.GET('/auth/session')),
  workspaces: () => reply<WorkspaceList>(api.GET('/auth/workspaces')),
  invite: (token: string) =>
    reply<InviteInfo>(api.GET('/auth/invites/{token}', { params: { path: { token } } })),
  acceptInvite: async (token: string, name: string | undefined, password: string) =>
    reply<SignInResult>(
      api.POST('/auth/invites/accept', {
        body: { token, password, ...(name === undefined ? {} : { name }) },
        headers: await csrfHeaders(),
      }),
    ),
  /**
   * USR-3. 422 names the field: `currentPassword` when it is wrong, else `password` with the failed
   * rule. On success every session ends, this one too: sign in again with the new password.
   */
  changePassword: async (currentPassword: string, password: string) =>
    reply<never>(
      api.POST('/auth/password/change', {
        body: { currentPassword, password },
        headers: await csrfHeaders(),
      }),
    ),
  signOut: async () => reply<never>(api.POST('/auth/sign-out', { headers: await csrfHeaders() })),
  /** USR-6: ends every session of this user, on every device. */
  signOutEverywhere: async () =>
    reply<never>(api.POST('/auth/sign-out-all', { headers: await csrfHeaders() })),
  terms: () => reply<TermsInfo>(api.GET('/auth/terms')),
  acceptTerms: async (version: string) =>
    reply<TermsAccepted>(
      api.POST('/auth/terms', { body: { version }, headers: await csrfHeaders() }),
    ),
  chooseWorkspace: async (workspaceId: string) =>
    reply<never>(
      api.POST('/auth/workspace', { body: { workspaceId }, headers: await csrfHeaders() }),
    ),
  /** A platform operator enters the console instead of a workspace; 403 for anyone else. */
  enterPlatform: async () =>
    reply<never>(api.POST('/auth/platform', { headers: await csrfHeaders() })),
};

/* ---------- companies (TEN-5): the user's permitted companies, by name (ADR-072) ---------- */

export type CompanyRecord = components['schemas']['Company'];
/** TEN-2: what a new company sends. */
export type NewCompany = components['schemas']['NewCompany'];
/** One company with its registered address (admins). */
export type CompanyDetail = components['schemas']['CompanyDetail'];
export type CompanyEdit = components['schemas']['CompanyEdit'];

export const companiesApi = {
  list: async (): Promise<CompanyRecord[]> => {
    const r = await reply<{ items: CompanyRecord[] }>(api.GET('/companies'));
    if (!r.ok) throw new Error(String(r.status));
    return (r.body as { items: CompanyRecord[] }).items;
  },
  /** Null when it is not one of the caller's own (404). */
  get: async (companyId: string): Promise<CompanyDetail | null> => {
    const r = await reply<CompanyDetail>(
      api.GET('/companies/{companyId}', { params: { path: { companyId } } }),
    );
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(String(r.status));
    return r.body as CompanyDetail;
  },
  /** The whole form (TEN-2); 200 with the new state. Audited by the server. */
  update: async (companyId: string, body: CompanyEdit) =>
    reply<CompanyDetail>(
      api.PUT('/companies/{companyId}', {
        params: { path: { companyId } },
        body,
        headers: await csrfHeaders(),
      }),
    ),
};

export type WorkspaceSettings = components['schemas']['WorkspaceSettings'];
export const workspaceApi = {
  settings: async (): Promise<WorkspaceSettings> => {
    const r = await reply<WorkspaceSettings>(api.GET('/workspace/settings'));
    if (!r.ok) throw new Error(String(r.status));
    return r.body as WorkspaceSettings;
  },
  saveSettings: async (body: WorkspaceSettings) =>
    reply<WorkspaceSettings>(
      api.PUT('/workspace/settings', { body, headers: await csrfHeaders() }),
    ),
};

/* ---------- platform console (T-0504, T-0505 routes; T-0313 screens: PLAT-1, PLAT-2, PLAT-4) ---------- */

export type ConsoleWorkspace = components['schemas']['ConsoleWorkspace'];
export type WorkspaceStatus = ConsoleWorkspace['status'];
export type PlatformFlags = components['schemas']['PlatformFlags'];
export type QueueOverview = components['schemas']['QueueOverview'];
export type DeadLetter = components['schemas']['DeadLetter'];
export type ApiUsage = components['schemas']['ApiUsage'];
export type CredentialExpiry = components['schemas']['CredentialExpiry'];
export type PlatformHealth = components['schemas']['PlatformHealth'];
export type AppSecretStatus = components['schemas']['AppSecretStatus'];
export type AppSecretName = AppSecretStatus['name'];
/** ADR-108 (5): the worker makes this one; nobody types it in. */
export type SettableSecretName = Exclude<AppSecretName, 'ebay.signing_key'>;
export type EbaySigningKey = components['schemas']['EbaySigningKey'];
export type Maintenance = components['schemas']['Maintenance'];
/** EBAY-11, DEL-3 (T-1503): the one eBay termination run and its progress. */
export type EbayTermination = components['schemas']['EbayTermination'];
export type EbayBudget = components['schemas']['EbayBudget'];
/** EBAY-8: eBay's own figures, read hourly; a null account is the app's own limit. */
export type EbayRateLimit = components['schemas']['EbayRateLimit'];
export interface LiveUsage {
  ebay_budget: EbayBudget[];
  ebay_rate_limits: EbayRateLimit[];
  items: Array<ApiUsage & { updated_at: string }>;
}
export type SecretSlot = 'current' | 'next';
export type StatusMove = 'suspend' | 'reactivate' | 'archive';
export interface IncidentInput {
  message: string;
  severity: Incident['severity'];
}

/**
 * A console read that failed. The status is kept, so the console can tell "sign in again" (401)
 * from "not allowed from here" (403: no platform flag, no MFA or outside the allowlist, PLAT-1).
 */
export class ConsoleError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`console ${String(status)}`);
    this.status = status;
  }
}

export async function read<T>(
  call: Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<T> {
  const r = await reply<T>(call);
  if (!r.ok) throw new ConsoleError(r.status);
  return r.body as T;
}

const wsPath = (workspaceId: string) => ({ params: { path: { workspaceId } } });

/** TEN-10: a limit left out is no limit. */
export interface NewWorkspace {
  name: string;
  max_channel_accounts: number | null;
  max_users: number | null;
}

/** Every route is `auth: platform` (PS-032, PS-033): IDs, names, statuses, dates and counts only. */
export const platformApi = {
  workspaces: async () =>
    (await read<{ items: ConsoleWorkspace[] }>(api.GET('/platform/workspaces'))).items,
  /** 201 with the new id only (TEN-7). */
  createWorkspace: async (body: NewWorkspace) =>
    reply<{ id: string }>(api.POST('/platform/workspaces', { body, headers: await csrfHeaders() })),
  /** 201 with the new id only; 409 for an archived workspace (TEN-2, PLAT-3). */
  createCompany: async (workspaceId: string, body: NewCompany) =>
    reply<{ id: string }>(
      api.POST('/platform/workspaces/{workspaceId}/companies', {
        ...wsPath(workspaceId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  /** 201; 409 once the workspace has an admin, or when it is archived (TEN-7, PLAT-3). */
  inviteFirstAdmin: async (workspaceId: string, email: string) =>
    reply<{ id: string }>(
      api.POST('/platform/workspaces/{workspaceId}/invites', {
        ...wsPath(workspaceId),
        body: { email },
        headers: await csrfHeaders(),
      }),
    ),
  /** 200 { ended }; 409 once the workspace has an admin (TEN-7, PLAT-3). */
  revokeInvites: async (workspaceId: string) =>
    reply<{ ended: number }>(
      api.POST('/platform/workspaces/{workspaceId}/invites/revoke', {
        ...wsPath(workspaceId),
        headers: await csrfHeaders(),
      }),
    ),
  /** 202 { id, status }; 409 for a move the current status does not allow (archive is final). */
  moveWorkspace: async (workspaceId: string, move: StatusMove) => {
    const init = { ...wsPath(workspaceId), headers: await csrfHeaders() };
    return reply<{ id: string; status: WorkspaceStatus }>(
      move === 'suspend'
        ? api.POST('/platform/workspaces/{workspaceId}/suspend', init)
        : move === 'reactivate'
          ? api.POST('/platform/workspaces/{workspaceId}/reactivate', init)
          : api.POST('/platform/workspaces/{workspaceId}/archive', init),
    );
  },
  /** 200 with the toggles; 409 for an archived workspace. */
  /** Only the modules named change. */
  setModules: async (workspaceId: string, modules: Partial<ConsoleWorkspace['modules']>) =>
    reply<ConsoleWorkspace['modules']>(
      api.PUT('/platform/workspaces/{workspaceId}/modules', {
        ...wsPath(workspaceId),
        body: modules,
        headers: await csrfHeaders(),
      }),
    ),
  flags: () => read<PlatformFlags>(api.GET('/platform/flags')),
  setFlags: async (flags: { public_signup: boolean }) =>
    reply<PlatformFlags>(api.PUT('/platform/flags', { body: flags, headers: await csrfHeaders() })),
  /** AMZ-2, AMZ-10: authorisations used and the LWA secret's dates; never a value. */
  amazonApp: () => read<AmazonApp>(api.GET('/platform/amazon-app')),
  jobs: async () => (await read<{ items: QueueOverview[] }>(api.GET('/platform/jobs'))).items,
  deadLetters: async (limit = 50) =>
    (
      await read<{ items: DeadLetter[] }>(
        api.GET('/platform/jobs/dead-letters', { params: { query: { limit } } }),
      )
    ).items,
  /** 202 { id }; 404 when it is no longer dead-lettered. */
  redrive: async (type: string, id: string) =>
    reply<{ id: string }>(
      api.POST('/platform/jobs/{type}/dead-letters/{id}/redrive', {
        params: { path: { type, id } },
        headers: await csrfHeaders(),
      }),
    ),
  /** YYYY-MM-DD, at most 92 days apart. */
  apiUsage: async (from: string, to: string) =>
    (
      await read<{ items: ApiUsage[] }>(
        api.GET('/platform/api-usage', { params: { query: { from, to } } }),
      )
    ).items,
  credentialExpiry: async (withinDays: number) =>
    (
      await read<{ items: CredentialExpiry[] }>(
        api.GET('/platform/credential-expiry', { params: { query: { within_days: withinDays } } }),
      )
    ).items,
  health: () => read<PlatformHealth>(api.GET('/platform/health')),
  /** SAFE-3: the global maintenance switch. */
  maintenance: () => read<Maintenance>(api.GET('/platform/maintenance')),
  setMaintenance: async (maintenance: boolean) =>
    reply<Maintenance>(
      api.PUT('/platform/maintenance', { body: { maintenance }, headers: await csrfHeaders() }),
    ),
  /** RL-5: today's usage, each row written as the call is made. */
  liveUsage: () => read<LiveUsage>(api.GET('/platform/api-usage/live')),
  incident: async () =>
    (await read<{ incident: Incident | null }>(api.GET('/platform/incident-banner'))).incident,
  setIncident: async (input: IncidentInput) =>
    reply<{ incident: Incident }>(
      api.PUT('/platform/incident-banner', { body: input, headers: await csrfHeaders() }),
    ),
  clearIncident: async () =>
    reply<never>(api.DELETE('/platform/incident-banner', { headers: await csrfHeaders() })),
  /** EBAY-11: the eBay termination, or null if none was started (there is at most one). */
  ebayTermination: async () =>
    (await read<{ termination: EbayTermination | null }>(api.GET('/platform/ebay-termination')))
      .termination,
  /** 202 with the run; 400 unless confirm is the exact phrase; 409 once one was started. */
  startEbayTermination: async (confirm: 'TERMINATE EBAY') =>
    reply<{ termination: EbayTermination }>(
      api.POST('/platform/ebay-termination', { body: { confirm }, headers: await csrfHeaders() }),
    ),
  /** DEL-3: a text file; 404 when none was started, 409 until it has completed. */
  ebayTerminationCertificate: () =>
    reply<Blob>(api.GET('/platform/ebay-termination/certificate', { parseAs: 'blob' })),
  appSecrets: async () =>
    (await read<{ items: AppSecretStatus[] }>(api.GET('/platform/app-secrets'))).items,
  /** Write-only (PLAT-4): 204 and nothing comes back. */
  setAppSecret: async (name: SettableSecretName, slot: SecretSlot, value: string) =>
    reply<never>(
      api.PUT('/platform/app-secrets/{name}/{slot}', {
        params: { path: { name, slot } },
        body: { value },
        headers: await csrfHeaders(),
      }),
    ),
  ebaySigningKey: async () =>
    (await read<{ signing_key: EbaySigningKey }>(api.GET('/platform/ebay-signing-key')))
      .signing_key,
  /** 202: the worker makes it within two minutes; 409 while one is being made. */
  requestEbaySigningKey: async () =>
    reply<{ signing_key: EbaySigningKey }>(
      api.POST('/platform/ebay-signing-key', { headers: await csrfHeaders() }),
    ),
  /** 204; 409 when there is no next value to promote. */
  promoteAppSecret: async (name: AppSecretName) =>
    reply<never>(
      api.POST('/platform/app-secrets/{name}/promote', {
        params: { path: { name } },
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- connections (T-0701, T-0702 routes; T-0314 screens: INT-4, SAFE-1, SAFE-2) ---------- */

export type Connection = components['schemas']['Connection'];
export type ConnectionDetail = components['schemas']['ConnectionDetail'];
export type ConnectionStatus = components['schemas']['ConnectionStatus'];
export type Provider = components['schemas']['Provider'];
export type ApiUsageToday = components['schemas']['ApiUsageToday'];
export type MaintenanceState = components['schemas']['MaintenanceState'];
export type BulkAction = components['schemas']['BulkAction'];
export type BulkPreview = components['schemas']['BulkPreview'];
export type BulkConfirmed = components['schemas']['BulkConfirmed'];

const accountPath = (accountId: string) => ({ params: { path: { accountId } } });

/** Connections is an admin tab; the server answers only the companies in the user's scope. */
export const connectionsApi = {
  list: async () =>
    read<{ items: Connection[]; maintenance: MaintenanceState }>(api.GET('/connections')),
  get: (accountId: string) =>
    read<ConnectionDetail>(api.GET('/connections/{accountId}', accountPath(accountId))),
  /** SAFE-2: answers the Connection with its new kill switch. */
  setKillSwitch: async (accountId: string, paused: boolean) =>
    reply<Connection>(
      api.PUT('/connections/{accountId}/kill-switch', {
        ...accountPath(accountId),
        body: { paused },
        headers: await csrfHeaders(),
      }),
    ),
  /** The provider's consent URL; 409 for an API-key provider. */
  authorise: async (accountId: string) =>
    reply<{ redirect_url: string }>(
      api.POST('/connections/{accountId}/authorise', {
        ...accountPath(accountId),
        headers: await csrfHeaders(),
      }),
    ),
};

/** M18 Amazon (T-1801 contract, T-0324 screens). */
export type AmazonConnection = components['schemas']['AmazonConnection'];
export type AmazonApp = components['schemas']['AmazonApp'];

export const amazonApi = {
  /** AMZ-6 (1): the consent page to send this tab to; 409 `amazon_auth_limit` (AMZ-2). */
  connect: async (body: { company_id: string; display_name: string }) =>
    reply<{ redirect_url: string }>(
      api.POST('/connections/amazon', { body, headers: await csrfHeaders() }),
    ),
  /** 404 before the account was ever authorised. */
  get: (accountId: string) =>
    read<AmazonConnection>(api.GET('/connections/{accountId}/amazon', accountPath(accountId))),
};

/* ---------- Amazon health, feedback, review requests (T-1802 routes, T-0327 screens) ---------- */

export type AmazonHealthCard = components['schemas']['AmazonHealthCard'];
export type AmazonMetric = components['schemas']['AmazonMetric'];
export type AmazonMetricKey = components['schemas']['AmazonMetricKey'];
export type AmazonHealthBand = components['schemas']['AmazonHealthBand'];
export type AmazonThresholds = components['schemas']['AmazonThresholds'];
export type AmazonThresholdSettings = components['schemas']['AmazonThresholdSettings'];
export type AmazonFeedback = components['schemas']['AmazonFeedback'];
export type AmazonFeedbackSummary = components['schemas']['AmazonFeedbackSummary'];
export type ReviewRequests = components['schemas']['ReviewRequests'];
export type ReviewRequestAccount = components['schemas']['ReviewRequestAccount'];
export type FeedbackRating = 'positive' | 'neutral' | 'negative';

/** Amazon only: eBay's figures have their own route and shape (HLT-3, AT-22). */
export const amazonHealthApi = {
  health: async (companyId: string | undefined) =>
    (
      await read<{ accounts: AmazonHealthCard[] }>(
        api.GET('/account-health/amazon', {
          params: { query: defined({ company_id: companyId }) },
        }),
      )
    ).accounts,
  thresholds: () => read<AmazonThresholdSettings>(api.GET('/account-health/amazon/thresholds')),
  /** Admins only, the whole form; 400 with the path of a wrong field. */
  setThresholds: async (body: AmazonThresholds) =>
    reply<AmazonThresholds>(
      api.PUT('/account-health/amazon/thresholds', { body, headers: await csrfHeaders() }),
    ),
  feedback: (q: {
    company_id?: string | undefined;
    channel_account_id?: string | undefined;
    rating?: FeedbackRating | undefined;
    page?: number | undefined;
    limit?: 20 | 50 | 100 | undefined;
  }) =>
    read<Paged<AmazonFeedback>>(
      api.GET('/customer-service/amazon/feedback', { params: { query: defined(q) } }),
    ),
  reviewRequests: (companyId: string | undefined) =>
    read<ReviewRequests>(
      api.GET('/customer-service/amazon/review-requests', {
        params: { query: defined({ company_id: companyId }) },
      }),
    ),
  /** Admins only; always both fields. */
  setReviewRequests: async (
    accountId: string,
    body: { enabled: boolean; excluded_skus: string[] },
  ) =>
    reply<ReviewRequestAccount>(
      api.PUT('/customer-service/amazon/review-requests/{accountId}', {
        ...accountPath(accountId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- Amazon buyer messages (T-1803 routes, T-0329 screens: CS-6) ---------- */

export type AmazonConversation = components['schemas']['AmazonConversation'];
export type AmazonMessage = components['schemas']['AmazonMessage'];
export type AmazonMessageAttachment = components['schemas']['AmazonMessageAttachment'];
export type AmazonMessaging = components['schemas']['AmazonMessaging'];
export type AmazonInboxView = 'open' | 'unread' | 'done';
export type AmazonThread = components['schemas']['AmazonThread'];

export interface AmazonConversationPage extends Paged<AmazonConversation> {
  view_counts: Record<AmazonInboxView, CappedCount>;
  updated_at: string | null;
}

const amazonConversation = (conversationId: string) => ({ params: { path: { conversationId } } });

/** Buyer text, the subject and file names come from `thread` and `download` alone. */
export const amazonMessagesApi = {
  conversations: (q: {
    company_id?: string | undefined;
    channel_account_id?: string | undefined;
    view: AmazonInboxView;
    page?: number | undefined;
    limit?: 20 | 50 | 100 | undefined;
  }) =>
    read<AmazonConversationPage>(
      api.GET('/customer-service/amazon/conversations', { params: { query: defined(q) } }),
    ),
  /** A logged read of buyer data: only when the user opens the conversation. */
  thread: async (id: string) =>
    read<AmazonThread>(
      api.POST('/customer-service/amazon/conversations/{conversationId}/view', {
        ...amazonConversation(id),
        headers: await csrfHeaders(),
      }),
    ),
  /** The same `client_ref` when one reply is tried again, so the buyer never gets it twice. */
  reply: async (id: string, body: { client_ref: string; text: string }) =>
    reply<AmazonMessage>(
      api.POST('/customer-service/amazon/conversations/{conversationId}/replies', {
        ...amazonConversation(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  /** Here only: Amazon is not told. */
  update: async (id: string, body: { read?: boolean; done?: boolean }) =>
    reply<AmazonConversation>(
      api.PATCH('/customer-service/amazon/conversations/{conversationId}', {
        ...amazonConversation(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  /** A logged read; 409 `file_not_ready` until the file is clean. */
  download: async (conversationId: string, attachmentId: string) =>
    reply<Blob>(
      api.POST(
        '/customer-service/amazon/conversations/{conversationId}/attachments/{attachmentId}/download',
        {
          params: { path: { conversationId, attachmentId } },
          headers: await csrfHeaders(),
          parseAs: 'blob',
        },
      ),
    ),
  setup: (accountId: string) =>
    read<AmazonMessaging>(
      api.GET('/connections/{accountId}/amazon-messages', accountPath(accountId)),
    ),
  /** Makes the account's address; again, the same one comes back. */
  start: async (accountId: string) =>
    reply<AmazonMessaging>(
      api.POST('/connections/{accountId}/amazon-messages', {
        ...accountPath(accountId),
        headers: await csrfHeaders(),
      }),
    ),
  /** 409 while the set-up is off. */
  test: async (accountId: string) =>
    reply<AmazonMessaging>(
      api.POST('/connections/{accountId}/amazon-messages/test', {
        ...accountPath(accountId),
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- Reminders and Notes (T-1401) ---------- */

export type Reminder = components['schemas']['Reminder'];
export type ReminderRecurrence = Reminder['recurrence'];
export type ReminderSnooze = 'hour' | 'tomorrow' | 'next_week';
export type Note = components['schemas']['Note'];
export type NoteSummary = components['schemas']['NoteSummary'];
export type ToolPerson = components['schemas']['ToolPerson'];

export interface ReminderInput {
  title: string;
  details: string;
  /** On the London clock. */
  due_date: string;
  due_time: string;
  recurrence: ReminderRecurrence;
  assignee_id: string;
}
export interface NoteInput {
  title: string;
  body: string;
  shared: boolean;
}

const reminderPath = (reminderId: string) => ({ params: { path: { reminderId } } });
const notePath = (noteId: string) => ({ params: { path: { noteId } } });

/** A change names the version it was made on: 409 `version_conflict` when that is not the latest. */
export const toolsApi = {
  reminders: (q: {
    state: 'open' | 'done';
    /** Due today or before (HOME-2). */
    due?: 'today' | undefined;
    page?: number | undefined;
    limit?: 20 | 50 | 100 | undefined;
  }) => read<Paged<Reminder>>(api.GET('/reminders', { params: { query: defined(q) } })),
  reminderAssignees: async () =>
    (await read<{ items: ToolPerson[] }>(api.GET('/reminder-assignees'))).items,
  createReminder: async (body: ReminderInput) =>
    reply<Reminder>(api.POST('/reminders', { body, headers: await csrfHeaders() })),
  updateReminder: async (id: string, body: ReminderInput & { expected_version: number }) =>
    reply<Reminder>(
      api.PUT('/reminders/{reminderId}', {
        ...reminderPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  completeReminder: async (id: string, version: number) =>
    reply<{ completed: Reminder; next: Reminder | null }>(
      api.POST('/reminders/{reminderId}/complete', {
        ...reminderPath(id),
        body: { expected_version: version },
        headers: await csrfHeaders(),
      }),
    ),
  snoozeReminder: async (id: string, version: number, until: ReminderSnooze) =>
    reply<Reminder>(
      api.POST('/reminders/{reminderId}/snooze', {
        ...reminderPath(id),
        body: { expected_version: version, until },
        headers: await csrfHeaders(),
      }),
    ),
  deleteReminder: async (id: string) =>
    reply<null>(
      api.DELETE('/reminders/{reminderId}', {
        ...reminderPath(id),
        headers: await csrfHeaders(),
      }),
    ),

  /** Without the text: that comes from `note`. */
  notes: (q: { page?: number | undefined; limit?: 20 | 50 | 100 | undefined }) =>
    read<Paged<NoteSummary>>(api.GET('/notes', { params: { query: defined(q) } })),
  note: (id: string) => read<Note>(api.GET('/notes/{noteId}', notePath(id))),
  createNote: async (body: NoteInput) =>
    reply<Note>(api.POST('/notes', { body, headers: await csrfHeaders() })),
  updateNote: async (id: string, body: NoteInput & { expected_version: number }) =>
    reply<Note>(
      api.PUT('/notes/{noteId}', { ...notePath(id), body, headers: await csrfHeaders() }),
    ),
  deleteNote: async (id: string) =>
    reply<null>(api.DELETE('/notes/{noteId}', { ...notePath(id), headers: await csrfHeaders() })),
};

/* ---------- eBay messages, feedback and health (T-1502 routes, T-0328 screens) ---------- */

export type EbayConversation = components['schemas']['EbayConversation'];
export type EbayMessage = components['schemas']['EbayMessage'];
export type EbayThread = components['schemas']['EbayThread'];
export type EbaySendState = components['schemas']['EbaySendState'];
export type ReplyTemplate = components['schemas']['ReplyTemplate'];
export type EbayFeedback = components['schemas']['EbayFeedback'];
export type EbayFeedbackRating = components['schemas']['EbayFeedbackRating'];
export type EbayFeedbackCounts = components['schemas']['EbayFeedbackCounts'];
export type EbayHealthCard = components['schemas']['EbayHealthCard'];
export type EbayStandards = components['schemas']['EbayStandards'];
export type EbayMetric = components['schemas']['EbayMetric'];
export type EbayMetricKey = components['schemas']['EbayMetricKey'];
export type EbaySellerLevel = components['schemas']['EbaySellerLevel'];
export type InboxView = 'open' | 'unread' | 'archived';

export interface EbayConversationPage extends Paged<EbayConversation> {
  view_counts: Record<InboxView, CappedCount>;
  updated_at: string | null;
}

const conversationPath = (conversationId: string) => ({ params: { path: { conversationId } } });

/** eBay messages, feedback and health (T-1502). Message text comes from `thread` alone. */
export const ebayServiceApi = {
  conversations: (q: {
    company_id?: string | undefined;
    channel_account_id?: string | undefined;
    view: InboxView;
    page?: number | undefined;
    limit?: 20 | 50 | 100 | undefined;
  }) =>
    read<EbayConversationPage>(
      api.GET('/customer-service/ebay/conversations', { params: { query: defined(q) } }),
    ),
  /** A logged read of buyer data (CS-2): only when the user opens the conversation. */
  thread: async (id: string) =>
    read<EbayThread>(
      api.POST('/customer-service/ebay/conversations/{conversationId}/view', {
        ...conversationPath(id),
        headers: await csrfHeaders(),
      }),
    ),
  /** The same `client_ref` when one reply is tried again, so the buyer never gets it twice. */
  reply: async (id: string, body: { client_ref: string; text: string }) =>
    reply<EbayMessage>(
      api.POST('/customer-service/ebay/conversations/{conversationId}/replies', {
        ...conversationPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  update: async (id: string, body: { read?: boolean; archived?: boolean }) =>
    reply<EbayConversation>(
      api.PATCH('/customer-service/ebay/conversations/{conversationId}', {
        ...conversationPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  templates: async () =>
    (await read<{ templates: ReplyTemplate[] }>(api.GET('/customer-service/reply-templates')))
      .templates,
  /** Admins only; always the whole list, in the order to show. */
  setTemplates: async (templates: ReplyTemplate[]) =>
    reply<{ templates: ReplyTemplate[] }>(
      api.PUT('/customer-service/reply-templates', {
        body: { templates },
        headers: await csrfHeaders(),
      }),
    ),
  feedback: (q: {
    company_id?: string | undefined;
    channel_account_id?: string | undefined;
    rating?: EbayFeedbackRating | undefined;
    page?: number | undefined;
    limit?: 20 | 50 | 100 | undefined;
  }) =>
    read<Paged<EbayFeedback>>(
      api.GET('/customer-service/ebay/feedback', { params: { query: defined(q) } }),
    ),
  feedbackCounts: async (companyId: string | undefined) =>
    (
      await read<{ accounts: EbayFeedbackCounts[] }>(
        api.GET('/customer-service/ebay/feedback/counts', {
          params: { query: defined({ company_id: companyId }) },
        }),
      )
    ).accounts,
  /** Public on eBay, and never changed afterwards. */
  replyFeedback: async (feedbackId: string, text: string) =>
    reply<EbayFeedback>(
      api.POST('/customer-service/ebay/feedback/{feedbackId}/reply', {
        params: { path: { feedbackId } },
        body: { text },
        headers: await csrfHeaders(),
      }),
    ),
  health: async (companyId: string | undefined) =>
    (
      await read<{ accounts: EbayHealthCard[] }>(
        api.GET('/account-health/ebay', {
          params: { query: defined({ company_id: companyId }) },
        }),
      )
    ).accounts,
};

/** SAFE-1: preview names every account; confirm sends the token only. */
export const bulkApi = {
  preview: async (
    action: BulkAction,
    channelAccountIds: string[],
    params?: Record<string, string | number | boolean | string[]>,
  ) =>
    reply<BulkPreview>(
      api.POST('/bulk-writes/preview', {
        body: {
          action,
          channel_account_ids: channelAccountIds,
          ...(params === undefined ? {} : { params }),
        },
        headers: await csrfHeaders(),
      }),
    ),
  /** 202; 404 for an unknown token; 409 when it expired, was used or the scope changed. */
  confirm: async (token: string) =>
    reply<BulkConfirmed>(
      api.POST('/bulk-writes/confirm', { body: { token }, headers: await csrfHeaders() }),
    ),
};

/* ---------- catalogue (T-0801 routes; T-0316 screens: CAT-1 to CAT-6) ---------- */

export type MasterSkuSummary = components['schemas']['MasterSkuSummary'];
export type MasterSku = components['schemas']['MasterSku'];
export type MasterSkuCreate = components['schemas']['MasterSkuCreate'];
export type MasterSkuUpdate = components['schemas']['MasterSkuUpdate'];
export type VatType = components['schemas']['VatType'];
export type VatRate = components['schemas']['VatRate'];
export type CogsEntry = components['schemas']['CogsEntry'];
export type CatalogueListing = components['schemas']['Listing'];
export type CsvImportReport = components['schemas']['CsvImportReport'];

export interface Paged<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  totalCapped: boolean;
}

export interface SkuQuery {
  page?: number;
  limit?: number;
  q?: string | undefined;
  active?: 'true' | 'false' | undefined;
  bundles?: 'true' | 'false' | undefined;
}

export interface ListingQuery {
  page?: number;
  limit?: number;
  q?: string | undefined;
  mapped?: 'true' | 'false' | undefined;
  channel_account_id?: string | undefined;
}

/** Drops undefined keys, so the query string carries only the filters in use. */
export function defined<T extends object>(q: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

const skuPath = (skuId: string) => ({ params: { path: { skuId } } });
const listingPath = (listingId: string) => ({ params: { path: { listingId } } });

/** The catalogue is workspace-shared (ARCHITECTURE 6.1); writes carry the CSRF header (SEC-1). */
export const catalogueApi = {
  skus: (q: SkuQuery) =>
    read<Paged<MasterSkuSummary>>(api.GET('/catalogue/skus', { params: { query: defined(q) } })),
  sku: (skuId: string) => read<MasterSku>(api.GET('/catalogue/skus/{skuId}', skuPath(skuId))),
  /** 201; 400 with field errors; 409 for a taken code or a bundle of a bundle. */
  createSku: async (body: MasterSkuCreate) =>
    reply<MasterSku>(api.POST('/catalogue/skus', { body, headers: await csrfHeaders() })),
  /** 409 for a VAT change on a bundle (CAT-3). */
  updateSku: async (skuId: string, body: MasterSkuUpdate) =>
    reply<MasterSku>(
      api.PATCH('/catalogue/skus/{skuId}', {
        ...skuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  manufacturers: async () =>
    (await read<{ items: string[] }>(api.GET('/catalogue/manufacturers'))).items,
  vatRates: async () => (await read<{ items: VatRate[] }>(api.GET('/catalogue/vat-rates'))).items,
  /** Admins only (settings tab); 409 when the type already has a rate from that day. */
  createVatRate: async (body: VatRate) =>
    reply<VatRate>(api.POST('/catalogue/vat-rates', { body, headers: await csrfHeaders() })),
  /** The same day again replaces it; 409 on a bundle (its COGS is derived, CAT-3). */
  setCogs: async (skuId: string, body: { cogs_pence: number; effective_from: string }) =>
    reply<CogsEntry>(
      api.POST('/catalogue/skus/{skuId}/cogs', {
        ...skuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  importCogs: async (csv: string, dryRun: boolean) =>
    reply<CsvImportReport>(
      api.POST('/catalogue/cogs/import', {
        body: { csv, dry_run: dryRun },
        headers: await csrfHeaders(),
      }),
    ),
  listings: (q: ListingQuery) =>
    read<Paged<CatalogueListing>>(
      api.GET('/catalogue/listings', { params: { query: defined(q) } }),
    ),
  /** 409 when the listing is mapped to another SKU (CAT-5: one listing, one SKU). */
  mapListing: async (listingId: string, masterSkuId: string) =>
    reply<CatalogueListing>(
      api.PUT('/catalogue/listings/{listingId}/mapping', {
        ...listingPath(listingId),
        body: { master_sku_id: masterSkuId },
        headers: await csrfHeaders(),
      }),
    ),
  unmapListing: async (listingId: string) =>
    reply<CatalogueListing>(
      api.DELETE('/catalogue/listings/{listingId}/mapping', {
        ...listingPath(listingId),
        headers: await csrfHeaders(),
      }),
    ),
  importMappings: async (csv: string, dryRun: boolean) =>
    reply<CsvImportReport>(
      api.POST('/catalogue/mappings/import', {
        body: { csv, dry_run: dryRun },
        headers: await csrfHeaders(),
      }),
    ),
  exportMappings: () => reply<Blob>(api.GET('/catalogue/mappings/export', { parseAs: 'blob' })),
};

/* ---------- stock (T-0901 routes; T-0317 screens: INV-1 to INV-10, AT-27) ---------- */

export type StockRow = components['schemas']['StockRow'];
export type StockDetail = components['schemas']['StockDetail'];
export type StockListing = components['schemas']['StockListing'];
export type StockMode = components['schemas']['StockMode'];
export type PushResult = components['schemas']['PushResult'];
export type Movement = components['schemas']['Movement'];
export type MovementKind = components['schemas']['MovementKind'];
export type AdjustReason = components['schemas']['AdjustReason'];
export type StockBuffer = components['schemas']['StockBuffer'];
export type AllocationResult = components['schemas']['AllocationResult'];
export type AllocationPush = components['schemas']['AllocationPush'];
export type StockFilter = 'oversold' | 'sync_failed' | 'manual' | 'bundles' | 'ebay_stale';

export interface StockQuery {
  page?: number;
  limit?: number;
  q?: string | undefined;
  filter?: StockFilter | undefined;
}

export interface MovementFilter {
  sku_id?: string | undefined;
  kind?: MovementKind | undefined;
  source?: 'order' | 'user' | 'system' | undefined;
  /** London days, YYYY-MM-DD, inclusive. */
  from?: string | undefined;
  to?: string | undefined;
}

const stockSkuPath = (skuId: string) => ({ params: { path: { skuId } } });

/** The stock engine's routes (M09). Hand movements carry a client_ref, so a resend is harmless. */
export const stockApi = {
  list: (q: StockQuery) =>
    read<Paged<StockRow>>(api.GET('/stock', { params: { query: defined(q) } })),
  get: (skuId: string) => read<StockDetail>(api.GET('/stock/{skuId}', stockSkuPath(skuId))),
  movements: (q: MovementFilter & { page?: number; limit?: number }) =>
    read<Paged<Movement>>(api.GET('/stock/movements', { params: { query: defined(q) } })),
  exportMovements: (q: MovementFilter) =>
    reply<Blob>(
      api.GET('/stock/movements/export', { params: { query: defined(q) }, parseAs: 'blob' }),
    ),
  /** 409 on a bundle (no stock of its own). */
  stockIn: async (
    skuId: string,
    body: { quantity: number; supplier?: string; notes?: string; client_ref: string },
  ) =>
    reply<Movement>(
      api.POST('/stock/{skuId}/stock-in', {
        ...stockSkuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  adjust: async (
    skuId: string,
    body: { delta: number; reason: AdjustReason; text?: string; client_ref: string },
  ) =>
    reply<Movement>(
      api.POST('/stock/{skuId}/adjustments', {
        ...stockSkuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  importStockTake: async (csv: string, dryRun: boolean) =>
    reply<CsvImportReport>(
      api.POST('/stock/stock-take/import', {
        body: { csv, dry_run: dryRun },
        headers: await csrfHeaders(),
      }),
    ),
  buffers: async () => (await read<{ items: StockBuffer[] }>(api.GET('/stock/buffers'))).items,
  setAccountBuffer: async (accountId: string, buffer: number) =>
    reply<StockBuffer>(
      api.PUT('/stock/buffers/{accountId}', {
        params: { path: { accountId } },
        body: { buffer },
        headers: await csrfHeaders(),
      }),
    ),
  /** null goes back to the account's buffer. */
  setListingBuffer: async (listingId: string, buffer: number | null) =>
    reply<StockListing>(
      api.PUT('/stock/listings/{listingId}/buffer', {
        params: { path: { listingId } },
        body: { buffer },
        headers: await csrfHeaders(),
      }),
    ),
  /** C7.2: 409 `version_conflict` when stock or settings changed since the form was read. */
  saveAllocation: async (
    skuId: string,
    body: {
      version: number;
      listings: Array<{ listing_id: string; mode: StockMode; manual_qty?: number }>;
    },
  ) =>
    reply<AllocationResult>(
      api.PUT('/stock/{skuId}/allocation', {
        ...stockSkuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  backToAuto: async (skuId: string, body: { listing_ids?: string[]; include_bundles?: boolean }) =>
    reply<AllocationResult>(
      api.POST('/stock/{skuId}/allocation/auto', {
        ...stockSkuPath(skuId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- orders (M10 routes, T-0318 screens: ORD-1, ORD-2, ORD-5 to ORD-9) ---------- */

export type OrderRow = components['schemas']['OrderRow'];
export type OrderDetail = components['schemas']['OrderDetail'];
export type OrderCustomer = components['schemas']['OrderCustomer'];
export type OrderGroup = components['schemas']['OrderGroup'];
export type OrderStatus = components['schemas']['OrderStatus'];
export type OrderFlag = components['schemas']['OrderFlag'];
export type ReturnRow = components['schemas']['ReturnRow'];
export type OrderShipment = components['schemas']['OrderShipment'];
export type OrderViewCounts = components['schemas']['OrderViewCounts'];
/** A count exact up to 10,000, else the cap with `capped` (ADR-096 3). */
export type CappedCount = components['schemas']['CappedCount'];

/** ORD-2 filters. Dates are London days. `q` is an order ref or SKU prefix, never buyer details. */
export interface OrderFilter {
  company_id?: string | undefined;
  channel_account_id?: string | undefined;
  /** Every account of one channel (HOME-2). */
  provider?: 'amazon' | 'ebay' | 'website' | undefined;
  status?: OrderStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  ship_by?: 'today' | 'overdue' | undefined;
  flag?: OrderFlag | undefined;
  /** ADR-096 (4): "Needs attention", open orders with any flag but FBA. */
  any_flag?: 'true' | undefined;
  q?: string | undefined;
}

/** A buyer search; it goes only in a POST body, never in a URL or browser storage (ORD-2). */
export interface BuyerSearch {
  buyer_name?: string | undefined;
  buyer_postcode?: string | undefined;
}

type PageOpts = { page?: number | undefined; limit?: 20 | 50 | 100 | undefined };
const orderPath = (orderId: string) => ({ params: { path: { orderId } } });

export const ordersApi = {
  list: (q: OrderFilter & PageOpts) =>
    read<Paged<OrderRow>>(api.GET('/orders', { params: { query: defined(q) } })),
  /** ADR-096 (3): one capped count per view, with the list's other filters. Ask on filter change. */
  viewCounts: async (q: Omit<OrderFilter, 'status' | 'ship_by' | 'flag' | 'any_flag'>) =>
    (
      await read<Paged<OrderRow> & { view_counts: OrderViewCounts }>(
        api.GET('/orders', { params: { query: { ...defined(q), counts: 'true', limit: 20 } } }),
      )
    ).view_counts,
  search: async (q: OrderFilter & PageOpts, buyer: BuyerSearch) =>
    read<Paged<OrderRow>>(
      api.POST('/orders/search', {
        params: { query: defined(q) },
        body: defined(buyer),
        headers: await csrfHeaders(),
      }),
    ),
  /** ORD-8: CSV with the list's filters; it holds no customer details. */
  exportCsv: (q: OrderFilter) =>
    reply<Blob>(api.GET('/orders/export', { params: { query: defined(q) }, parseAs: 'blob' })),
  get: (orderId: string) => read<OrderDetail>(api.GET('/orders/{orderId}', orderPath(orderId))),
  /** ORD-5: the full buyer record. Every call is logged; 404 once the details are gone. */
  customer: async (orderId: string) =>
    reply<OrderCustomer>(
      api.POST('/orders/{orderId}/customer', {
        ...orderPath(orderId),
        headers: await csrfHeaders(),
      }),
    ),
  setNotes: async (orderId: string, notes: string) =>
    reply<{ notes: string | null; notes_updated_at: string }>(
      api.PUT('/orders/{orderId}/notes', {
        ...orderPath(orderId),
        body: { notes },
        headers: await csrfHeaders(),
      }),
    ),
  returns: (q: Pick<OrderFilter, 'company_id' | 'channel_account_id' | 'from' | 'to'> & PageOpts) =>
    read<Paged<ReturnRow>>(api.GET('/returns', { params: { query: defined(q) } })),
  /** INV-3: the goods of a refund back on hand, once. 409 says in a sentence why not. */
  returnToStock: async (orderId: string, refundId: string) =>
    reply<{ return_to_stock: true }>(
      api.POST('/orders/{orderId}/refunds/{refundId}/return-to-stock', {
        params: { path: { orderId, refundId } },
        headers: await csrfHeaders(),
      }),
    ),
  /** "Not the same buyer" (ORD-9): these orders are never grouped again. */
  dismissGroup: async (groupId: string, reason: string) =>
    reply<never>(
      api.POST('/order-groups/{groupId}/dismiss', {
        params: { path: { groupId } },
        body: { reason },
        headers: await csrfHeaders(),
      }),
    ),
  /** ADR-057: one order out of its group for good; returns the group as it now stands. */
  removeFromGroup: async (groupId: string, orderId: string, reason: string) =>
    reply<OrderGroup>(
      api.POST('/order-groups/{groupId}/members/{orderId}/remove', {
        params: { path: { groupId, orderId } },
        body: { reason },
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- shipping (M12 routes, T-0320 screens: SHP-1 to SHP-9, TRK-3, EVRI) ---------- */

export type CarrierAccount = components['schemas']['CarrierAccount'];
export type CarrierService = components['schemas']['CarrierService'];
export type DeskRow = components['schemas']['DeskRow'];
export type DeliveryLevel = NonNullable<CarrierAccount['services'][number]['level']>;
export type DeskCounts = components['schemas']['DeskCounts'];
export type LabelOrderRequest = components['schemas']['LabelOrderRequest'];
export type LabelBatch = components['schemas']['LabelBatch'];
export type LabelBatchItem = components['schemas']['LabelBatchItem'];
export type LabelRefusal = components['schemas']['LabelRefusal'];
export type Shipment = components['schemas']['Shipment'];
export type ReconcileItem = components['schemas']['ReconcileItem'];
export type TrackingPush = components['schemas']['TrackingPush'];
export type ShippingSettings = components['schemas']['ShippingSettings'];
export type ShippingRule = components['schemas']['ShippingRule'];
export type ServiceCost = components['schemas']['ServiceCost'];
export type LabelFormat = components['schemas']['LabelFormat'];
/** A rule as the editor sends it: a new rule has no id yet. */
export type ShippingRuleDraft = Omit<ShippingRule, 'id'> & { id?: string };

export interface DeskFilter {
  company_id?: string | undefined;
  channel_account_id?: string | undefined;
  ship_by?: 'today' | 'overdue' | 'tomorrow' | undefined;
  page?: number | undefined;
  limit?: 20 | 50 | 100 | undefined;
}

const shipmentPath = (shipmentId: string) => ({ params: { path: { shipmentId } } });

/** The shipping desk's routes. Label files are streamed once and never stored in the browser. */
export const shippingApi = {
  desk: (q: DeskFilter) =>
    read<Paged<DeskRow> & { counts: DeskCounts }>(
      api.GET('/shipping/desk', { params: { query: defined(q) } }),
    ),
  carriers: async () =>
    (await read<{ items: CarrierAccount[] }>(api.GET('/shipping/carriers'))).items,
  settings: () => read<ShippingSettings>(api.GET('/shipping/settings')),
  saveSettings: async (body: ShippingSettings) =>
    reply<ShippingSettings>(api.PUT('/shipping/settings', { body, headers: await csrfHeaders() })),
  rules: async () => (await read<{ items: ShippingRule[] }>(api.GET('/shipping/rules'))).items,
  saveRules: async (items: ShippingRuleDraft[]) =>
    reply<{ items: ShippingRule[] }>(
      api.PUT('/shipping/rules', { body: { items }, headers: await csrfHeaders() }),
    ),
  /** 202 with the batch; poll `batch` until `done`. */
  createLabels: async (orders: LabelOrderRequest[]) =>
    reply<LabelBatch>(
      api.POST('/shipping/labels', { body: { orders }, headers: await csrfHeaders() }),
    ),
  /** SHP-9: one label for 2 to 20 orders of one buyer; 409 `order_changed` buys nothing. */
  shipTogether: async (body: {
    group_id: string;
    order_ids: string[];
    carrier_account_id: string;
    service_code: string;
    parcels: Array<{ weight_g: number }>;
    confirm_shortened?: boolean;
  }) =>
    reply<LabelBatch>(api.POST('/shipping/ship-together', { body, headers: await csrfHeaders() })),
  batch: (batchId: string) =>
    read<LabelBatch>(api.GET('/shipping/batches/{batchId}', { params: { path: { batchId } } })),
  printLabels: async (shipmentIds: string[]) =>
    reply<Blob>(
      api.POST('/shipping/labels/print', {
        body: { shipment_ids: shipmentIds },
        headers: await csrfHeaders(),
        parseAs: 'blob',
      }),
    ),
  shipment: (shipmentId: string) =>
    read<Shipment>(api.GET('/shipping/shipments/{shipmentId}', shipmentPath(shipmentId))),
  /** 200 is the PDF; 202 means the label is being fetched again (never a new label). */
  reprint: async (shipmentId: string) =>
    reply<Blob>(
      api.POST('/shipping/shipments/{shipmentId}/reprint', {
        ...shipmentPath(shipmentId),
        body: null,
        headers: await csrfHeaders(),
        parseAs: 'blob',
      }),
    ),
  /** SHP-5: 409 `tracking_sent` once tracking has gone to the channel. */
  void: async (shipmentId: string) =>
    reply<Shipment>(
      api.POST('/shipping/shipments/{shipmentId}/void', {
        ...shipmentPath(shipmentId),
        body: null,
        headers: await csrfHeaders(),
      }),
    ),
  reconcile: (q: { page?: number | undefined; limit?: 20 | 50 | 100 | undefined }) =>
    read<Paged<ReconcileItem>>(api.GET('/shipping/reconcile', { params: { query: defined(q) } })),
  markReconciled: async (parcelId: string) =>
    reply<never>(
      api.POST('/shipping/reconcile/{parcelId}/done', {
        params: { path: { parcelId } },
        body: null,
        headers: await csrfHeaders(),
      }),
    ),
  confirmAddressCheck: async (orderId: string) =>
    reply<never>(
      api.POST('/orders/{orderId}/address-check', {
        params: { path: { orderId } },
        body: null,
        headers: await csrfHeaders(),
      }),
    ),
  /** 404 while the packing slip setting is off. */
  packingSlips: async (orderIds: string[]) =>
    reply<Blob>(
      api.POST('/shipping/packing-slips', {
        body: { order_ids: orderIds },
        headers: await csrfHeaders(),
        parseAs: 'blob',
      }),
    ),
  tracking: async (orderId: string) =>
    (
      await read<{ items: TrackingPush[] }>(
        api.GET('/orders/{orderId}/tracking', { params: { path: { orderId } } }),
      )
    ).items,
  /** Admins only. */
  resendTracking: async (pushId: string) =>
    reply<TrackingPush>(
      api.POST('/shipping/tracking/{pushId}/resend', {
        params: { path: { pushId } },
        body: null,
        headers: await csrfHeaders(),
      }),
    ),
};

/** Carrier setup on Connections (admins): Evri's code flow and the label cost per service. */
export const carrierSetupApi = {
  evriAuthoriseUrl: async () =>
    (await read<{ url: string }>(api.GET('/connections/evri/authorise-url'))).url,
  connectEvri: async (body: { company_id: string; display_name: string; auth_code: string }) =>
    reply<Connection>(api.POST('/connections/evri', { body, headers: await csrfHeaders() })),
  reauthoriseEvri: async (accountId: string, authCode: string) =>
    reply<Connection>(
      api.POST('/connections/{accountId}/evri/reauthorise', {
        ...accountPath(accountId),
        body: { auth_code: authCode },
        headers: await csrfHeaders(),
      }),
    ),
  costs: async (accountId: string) =>
    (
      await read<{ items: ServiceCost[] }>(
        api.GET('/connections/{accountId}/service-costs', accountPath(accountId)),
      )
    ).items,
  saveCosts: async (accountId: string, items: ServiceCost[]) =>
    reply<{ items: ServiceCost[] }>(
      api.PUT('/connections/{accountId}/service-costs', {
        ...accountPath(accountId),
        body: { items },
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- website setup and disconnect (M11 routes, T-0319: WEB-1) ---------- */

export type WebsiteSettings = components['schemas']['WebsiteSettings'];
export type WebsiteKeys = components['schemas']['WebsiteKeys'];
export type WebsiteConnectionCreated = components['schemas']['WebsiteConnectionCreated'];
export type AccountDisconnected = components['schemas']['AccountDisconnected'];

/**
 * Website setup (admins, only while the website_connector module is on: 404 otherwise). The
 * inbound key and signing secret come back once, from create and reissue only.
 */
export const websiteApi = {
  create: async (body: {
    company_id: string;
    display_name: string;
    base_url: string;
    outbound_api_key: string;
  }) =>
    reply<WebsiteConnectionCreated>(
      api.POST('/connections/website', { body, headers: await csrfHeaders() }),
    ),
  settings: (accountId: string) =>
    read<WebsiteSettings>(api.GET('/connections/{accountId}/website', accountPath(accountId))),
  update: async (accountId: string, body: { base_url?: string; outbound_api_key?: string }) =>
    reply<WebsiteSettings>(
      api.PUT('/connections/{accountId}/website', {
        ...accountPath(accountId),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  /** The old key and secret stop working at once. */
  reissueKeys: async (accountId: string) =>
    reply<WebsiteKeys>(
      api.POST('/connections/{accountId}/website/keys', {
        ...accountPath(accountId),
        headers: await csrfHeaders(),
      }),
    ),
  /** Any channel account: listings end, writes stop, history stays. */
  disconnect: async (accountId: string) =>
    reply<AccountDisconnected>(
      api.POST('/connections/{accountId}/disconnect', {
        ...accountPath(accountId),
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- finance (T-1601 routes; T-0322 screens: EXP-1 to EXP-7, REC, IMP and PAY) ---------- */

export type Expense = components['schemas']['Expense'];
export type ExpenseDetail = components['schemas']['ExpenseDetail'];
export type ExpenseCreate = components['schemas']['ExpenseCreate'];
export type ExpenseUpdate = components['schemas']['ExpenseUpdate'];
export type ExpenseMoney = components['schemas']['ExpenseMoney'];
export type ExpenseTotals = components['schemas']['ExpenseTotals'];
export type ExpenseCategory = components['schemas']['ExpenseCategory'];
export type ExpenseAttachment = components['schemas']['ExpenseAttachment'];
export type FinanceHistoryEntry = components['schemas']['FinanceHistoryEntry'];
export type ExpenseImportInput = components['schemas']['ExpenseImportInput'];
export type ExpenseImportPreview = components['schemas']['ExpenseImportPreview'];
export type ExpenseImportRow = components['schemas']['ExpenseImportRow'];
export type ExpenseImportResult = components['schemas']['ExpenseImportResult'];
export type Supplier = components['schemas']['Supplier'];
export type SupplierBankDetails = components['schemas']['SupplierBankDetails'];
export type RecurringExpense = components['schemas']['RecurringExpense'];
export type RecurringExpenseCreate = components['schemas']['RecurringExpenseCreate'];
export type RecurringExpenseUpdate = components['schemas']['RecurringExpenseUpdate'];
export type RecurringFrequency = components['schemas']['RecurringFrequency'];
export type RecurringState = components['schemas']['RecurringState'];
export type Employee = components['schemas']['Employee'];
export type EmployeeCreate = components['schemas']['EmployeeCreate'];
export type EmployeeUpdate = components['schemas']['EmployeeUpdate'];
export type PayrollRecord = components['schemas']['PayrollRecord'];
export type PayrollRecordCreate = components['schemas']['PayrollRecordCreate'];
export type PayrollRecordUpdate = components['schemas']['PayrollRecordUpdate'];
export type PayrollTotals = components['schemas']['PayrollTotals'];

interface PageAsk {
  page?: number;
  limit?: number;
}

export interface ExpenseQuery extends PageAsk {
  company_id?: string | undefined;
  status?: 'paid' | 'unpaid' | undefined;
  supplier_id?: string | undefined;
  category_id?: string | undefined;
  /** London days on the invoice date, YYYY-MM-DD, inclusive. */
  from?: string | undefined;
  to?: string | undefined;
  overdue?: 'true' | 'false' | undefined;
  q?: string | undefined;
}

export interface PayrollQuery extends PageAsk {
  company_id?: string | undefined;
  employee_id?: string | undefined;
  /** YYYY-MM, inclusive. */
  from_month?: string | undefined;
  to_month?: string | undefined;
}

const expensePath = (expenseId: string) => ({ params: { path: { expenseId } } });
const attachmentPath = (expenseId: string, attachmentId: string) => ({
  params: { path: { expenseId, attachmentId } },
});
const supplierPath = (supplierId: string) => ({ params: { path: { supplierId } } });
const recurringPath = (recurringId: string) => ({ params: { path: { recurringId } } });
const employeePath = (employeeId: string) => ({ params: { path: { employeeId } } });
const payrollPath = (payrollId: string) => ({ params: { path: { payrollId } } });

/**
 * Finance I (ADR-102). Expenses, recurring entries, employees and payroll follow the company
 * switcher (no company_id = the user's permitted companies); suppliers and categories are shared.
 */
export const financeApi = {
  categories: async () =>
    (await read<{ items: ExpenseCategory[] }>(api.GET('/finance/categories'))).items,

  suppliers: (q: PageAsk & { q?: string | undefined }) =>
    read<Paged<Supplier>>(api.GET('/finance/suppliers', { params: { query: defined(q) } })),
  createSupplier: async (body: { name: string; vat_number: string | null }) =>
    reply<Supplier>(api.POST('/finance/suppliers', { body, headers: await csrfHeaders() })),
  updateSupplier: async (id: string, body: { name: string; vat_number: string | null }) =>
    reply<Supplier>(
      api.PATCH('/finance/suppliers/{supplierId}', {
        ...supplierPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  /** EXP-3: admins only, and only when asked to show them. Never cache the answer. */
  bankDetails: (id: string) =>
    reply<{ bank_details: SupplierBankDetails | null }>(
      api.GET('/finance/suppliers/{supplierId}/bank-details', supplierPath(id)),
    ),
  setBankDetails: async (id: string, details: SupplierBankDetails | null) =>
    reply<Supplier>(
      api.PUT('/finance/suppliers/{supplierId}/bank-details', {
        ...supplierPath(id),
        body: { bank_details: details },
        headers: await csrfHeaders(),
      }),
    ),

  expenses: (q: ExpenseQuery) =>
    read<Paged<Expense> & { totals: ExpenseTotals }>(
      api.GET('/finance/expenses', { params: { query: defined(q) } }),
    ),
  expense: (id: string) =>
    read<ExpenseDetail>(api.GET('/finance/expenses/{expenseId}', expensePath(id))),
  /** 422 `reason_required` when the company is not the purchasing company (EXP-4). */
  createExpense: async (body: ExpenseCreate) =>
    reply<Expense>(api.POST('/finance/expenses', { body, headers: await csrfHeaders() })),
  updateExpense: async (id: string, body: ExpenseUpdate) =>
    reply<Expense>(
      api.PATCH('/finance/expenses/{expenseId}', {
        ...expensePath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  moveExpense: async (id: string, companyId: string, reason: string) =>
    reply<Expense>(
      api.POST('/finance/expenses/{expenseId}/move', {
        ...expensePath(id),
        body: { company_id: companyId, reason },
        headers: await csrfHeaders(),
      }),
    ),
  markPaid: async (id: string, paidDate: string) =>
    reply<Expense>(
      api.POST('/finance/expenses/{expenseId}/paid', {
        ...expensePath(id),
        body: { paid_date: paidDate },
        headers: await csrfHeaders(),
      }),
    ),
  deleteExpense: async (id: string) =>
    reply<never>(
      api.DELETE('/finance/expenses/{expenseId}', {
        ...expensePath(id),
        headers: await csrfHeaders(),
      }),
    ),

  /** EXP-6: 413 over 10 MB, 415 for another file type. */
  attach: async (id: string, filename: string, contentBase64: string) =>
    reply<ExpenseAttachment>(
      api.POST('/finance/expenses/{expenseId}/attachments', {
        ...expensePath(id),
        body: { filename, content_base64: contentBase64 },
        headers: await csrfHeaders(),
      }),
    ),
  /** A 5-minute link; 409 `file_not_ready` until the scan marks the file clean. */
  attachmentLink: (id: string, attachmentId: string) =>
    reply<{ url: string; expires_at: string }>(
      api.GET(
        '/finance/expenses/{expenseId}/attachments/{attachmentId}/link',
        attachmentPath(id, attachmentId),
      ),
    ),
  deleteAttachment: async (id: string, attachmentId: string) =>
    reply<never>(
      api.DELETE('/finance/expenses/{expenseId}/attachments/{attachmentId}', {
        ...attachmentPath(id, attachmentId),
        headers: await csrfHeaders(),
      }),
    ),

  previewImport: async (body: ExpenseImportInput) =>
    reply<ExpenseImportPreview>(
      api.POST('/finance/imports/preview', { body, headers: await csrfHeaders() }),
    ),
  /**
   * Saves every kept row or none (422 `import_has_errors`). The reason goes with a preview that
   * says `needs_reason` (422 `reason_required`).
   */
  commitImport: async (body: ExpenseImportInput & { reason?: string }) =>
    reply<ExpenseImportResult>(
      api.POST('/finance/imports/commit', { body, headers: await csrfHeaders() }),
    ),
  importTemplate: () => reply<Blob>(api.GET('/finance/imports/template', { parseAs: 'blob' })),

  recurring: (
    q: PageAsk & { company_id?: string | undefined; state?: RecurringState | undefined },
  ) =>
    read<Paged<RecurringExpense>>(api.GET('/finance/recurring', { params: { query: defined(q) } })),
  createRecurring: async (body: RecurringExpenseCreate) =>
    reply<RecurringExpense>(api.POST('/finance/recurring', { body, headers: await csrfHeaders() })),
  updateRecurring: async (id: string, body: RecurringExpenseUpdate) =>
    reply<RecurringExpense>(
      api.PATCH('/finance/recurring/{recurringId}', {
        ...recurringPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  pauseRecurring: async (id: string) =>
    reply<RecurringExpense>(
      api.POST('/finance/recurring/{recurringId}/pause', {
        ...recurringPath(id),
        headers: await csrfHeaders(),
      }),
    ),
  resumeRecurring: async (id: string) =>
    reply<RecurringExpense>(
      api.POST('/finance/recurring/{recurringId}/resume', {
        ...recurringPath(id),
        headers: await csrfHeaders(),
      }),
    ),
  endRecurring: async (id: string) =>
    reply<RecurringExpense>(
      api.POST('/finance/recurring/{recurringId}/end', {
        ...recurringPath(id),
        headers: await csrfHeaders(),
      }),
    ),

  employees: (
    q: PageAsk & {
      company_id?: string | undefined;
      active?: 'true' | 'false' | undefined;
      q?: string | undefined;
    },
  ) => read<Paged<Employee>>(api.GET('/finance/employees', { params: { query: defined(q) } })),
  createEmployee: async (body: EmployeeCreate) =>
    reply<Employee>(api.POST('/finance/employees', { body, headers: await csrfHeaders() })),
  updateEmployee: async (id: string, body: EmployeeUpdate) =>
    reply<Employee>(
      api.PATCH('/finance/employees/{employeeId}', {
        ...employeePath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),

  payroll: (q: PayrollQuery) =>
    read<Paged<PayrollRecord> & { totals: PayrollTotals }>(
      api.GET('/finance/payroll', { params: { query: defined(q) } }),
    ),
  createPayroll: async (body: PayrollRecordCreate) =>
    reply<PayrollRecord>(api.POST('/finance/payroll', { body, headers: await csrfHeaders() })),
  updatePayroll: async (id: string, body: PayrollRecordUpdate) =>
    reply<PayrollRecord>(
      api.PATCH('/finance/payroll/{payrollId}', {
        ...payrollPath(id),
        body,
        headers: await csrfHeaders(),
      }),
    ),
  deletePayroll: async (id: string) =>
    reply<never>(
      api.DELETE('/finance/payroll/{payrollId}', {
        ...payrollPath(id),
        headers: await csrfHeaders(),
      }),
    ),
};

/* ---------- audit log (AUD-4): admin only, read only ---------- */

export type AuditEvent = components['schemas']['AuditEvent'];
export type AuditFilter = Omit<
  NonNullable<paths['/audit-events']['get']['parameters']['query']>,
  'cursor' | 'limit'
>;
export type AuditAction = NonNullable<AuditFilter['action']>;
export type AuditEntityType = NonNullable<AuditFilter['entity_type']>;

export const auditApi = {
  /** Newest first. The route pages by cursor and gives no total. */
  list: (q: AuditFilter, cursor: string | undefined, limit = 50) =>
    read<{ items: AuditEvent[]; next_cursor: string | null }>(
      api.GET('/audit-events', {
        params: { query: { ...q, limit, ...(cursor === undefined ? {} : { cursor }) } },
      }),
    ),
  /** The matching events as CSV; the export is itself audited. 400 when too many match. */
  exportCsv: (q: AuditFilter) =>
    reply<Blob>(api.GET('/audit-events/export', { params: { query: q }, parseAs: 'blob' })),
};
