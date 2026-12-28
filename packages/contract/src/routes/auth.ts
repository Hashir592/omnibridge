import { z } from 'zod';
import { ADMIN_ONLY_TABS, TICKABLE_TABS } from '../metadata.ts';
import { defineRoute } from '../route.ts';
import { ProviderSchema } from './connections.ts';

/*
 * Sign-in, MFA, password reset and the workspace picker (T-0203). The shapes are ADR-048 (PS-016)
 * exactly, camelCase as the SPA has them in apps/ui/src/auth/shapes.ts. Errors are the usual
 * problem bodies:
 * - 401 unauthorized: a wrong email or password (one answer for both), or a wrong code
 * - 429 rate_limited with Retry-After: locked (USR-5), slowed down (ADR-008) or too busy
 * - 422 validation_failed: errors[].path names the field; for a password, message is the rule
 * - 404 not_found: a reset link that is unknown, used or expired (one answer for all)
 * Every state-changing route needs the Origin check and the CSRF token (SEC-1).
 */

const Email = z.string().trim().min(3).max(254);
const Password = z.string().min(1).max(1024);
const NoBody = z.null();

/** Auth routes sit outside the app's tabs and companies. */
const outsideTabs = { tab: 'none', adminOnly: false, companyScoped: false } as const;

export const SignInResultSchema = z
  .object({ next: z.enum(['mfa_code', 'mfa_setup']) })
  .meta({ id: 'SignInResult' });

export const MfaResultSchema = z
  .object({
    /**
     * `password_change`: the password is over 365 days old (USR-3, ADR-050). `terms`: the current
     * terms and privacy policy are not accepted yet (WWW-7).
     */
    next: z.enum(['workspace_picker', 'app', 'password_change', 'terms']),
    /** Recovery-code sign in only: how many unused codes are left. */
    recoveryCodesLeft: z.number().int().min(0).max(10).optional(),
  })
  .meta({ id: 'MfaResult' });

export const MfaEnrolmentSchema = z
  .object({
    /** Base32, grouped in fours for reading. */
    secret: z.string(),
    /** What the authenticator shows, with the email masked. */
    label: z.string(),
    /** The otpauth URI as a QR module matrix: one string per row, '1' = dark. */
    qr: z.array(z.string().regex(/^[01]+$/)),
  })
  .meta({ id: 'MfaEnrolment' });

export const MfaConfirmResultSchema = z
  .object({ recoveryCodes: z.array(z.string()).length(10) })
  .meta({ id: 'MfaConfirmResult' });

export const ResetTokenInfoSchema = z
  .object({ emailMasked: z.string(), expiresAt: z.iso.datetime() })
  .meta({ id: 'ResetTokenInfo' });

/**
 * The module toggles of one workspace (PLAT-2, ADR-059, PS-024). Off unless the platform turned
 * the module on; more modules join here later.
 */
export const WorkspaceModulesSchema = z
  .object({
    website_connector: z.boolean(),
    /** ADS-1: the Advertising tab and Amazon Ads under Connections. Without it, show neither. */
    advertising: z.boolean(),
  })
  .meta({ id: 'WorkspaceModules' });

/** The incident banner a platform admin set (PLAT-2): shown to every signed-in user. */
export const IncidentSchema = z
  .object({
    /** Plain text, 1 to 200 characters, no email address. */
    message: z.string(),
    severity: z.enum(['info', 'warning', 'critical']),
    set_at: z.iso.datetime(),
  })
  .meta({ id: 'Incident' });

export const WorkspaceChoiceSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    role: z.enum(['admin', 'member']),
    companies: z.number().int().min(0),
    modules: WorkspaceModulesSchema,
  })
  .meta({ id: 'WorkspaceChoice' });

/**
 * The picker's answer (USR-2): the user's workspaces, and whether the user is a platform admin
 * now, so the picker offers the console only to them (PS-034, ADR-075). The console still checks
 * everything itself (PLAT-1).
 */
export const WorkspaceListSchema = z
  .object({
    workspaces: z.array(WorkspaceChoiceSchema),
    platform_admin: z.boolean(),
  })
  .meta({ id: 'WorkspaceList' });

/** Sets the `__Host-ob_csrf` cookie the SPA echoes in `x-csrf-token` (SEC-1). */
export const getCsrf = defineRoute({
  id: 'getCsrf',
  method: 'GET',
  path: '/auth/csrf',
  summary: 'Set the CSRF cookie',
  responses: { 204: NoBody },
  auth: 'public',
  ...outsideTabs,
});

/** (1) Email and password (USR-5). Sets a pre-MFA session cookie, 10 minutes. */
export const signIn = defineRoute({
  id: 'signIn',
  method: 'POST',
  path: '/auth/sign-in',
  summary: 'Sign in with email and password',
  body: z.object({ email: Email, password: Password }),
  responses: { 200: SignInResultSchema },
  auth: 'public',
  ...outsideTabs,
});

/** (2) The 6-digit code from the authenticator (USR-4). */
export const verifyMfa = defineRoute({
  id: 'verifyMfa',
  method: 'POST',
  path: '/auth/mfa/verify',
  summary: 'Finish sign in with an authenticator code',
  body: z.object({ code: z.string().trim().min(1).max(16) }),
  responses: { 200: MfaResultSchema },
  auth: 'pre-mfa',
  ...outsideTabs,
});

/** (3) One of the 10 single-use recovery codes (USR-4). */
export const useRecoveryCode = defineRoute({
  id: 'useRecoveryCode',
  method: 'POST',
  path: '/auth/mfa/recovery',
  summary: 'Finish sign in with a recovery code',
  body: z.object({ code: z.string().trim().min(1).max(64) }),
  responses: { 200: MfaResultSchema },
  auth: 'pre-mfa',
  ...outsideTabs,
});

/** (4) A new TOTP secret, not active until confirmed. Never cached, never logged. */
export const startMfaEnrolment = defineRoute({
  id: 'startMfaEnrolment',
  method: 'POST',
  path: '/auth/mfa/enrolment',
  summary: 'Start setting up two-step sign in',
  responses: { 200: MfaEnrolmentSchema },
  auth: 'pre-mfa',
  ...outsideTabs,
});

/** (5) Confirms the secret with its first code; the recovery codes are shown once. */
export const confirmMfaEnrolment = defineRoute({
  id: 'confirmMfaEnrolment',
  method: 'POST',
  path: '/auth/mfa/enrolment/confirm',
  summary: 'Confirm two-step sign in',
  body: z.object({ code: z.string().trim().min(1).max(16) }),
  responses: { 200: MfaConfirmResultSchema },
  auth: 'pre-mfa',
  ...outsideTabs,
});

/** (6) Always 202, account or not (USR-7). */
export const forgotPassword = defineRoute({
  id: 'forgotPassword',
  method: 'POST',
  path: '/auth/password/forgot',
  summary: 'Email a password reset link',
  body: z.object({ email: Email }),
  responses: { 202: NoBody },
  auth: 'public',
  ...outsideTabs,
});

/** (7) Whether a reset link is usable; 404 for unknown, used or expired. */
export const getPasswordReset = defineRoute({
  id: 'getPasswordReset',
  method: 'GET',
  path: '/auth/password/reset/:token',
  summary: 'Check a password reset link',
  params: z.object({ token: z.string().min(1).max(128) }),
  responses: { 200: ResetTokenInfoSchema },
  auth: 'public',
  ...outsideTabs,
});

/** (7) Sets the new password (USR-3). MFA is still needed to sign in afterwards. */
export const resetPassword = defineRoute({
  id: 'resetPassword',
  method: 'POST',
  path: '/auth/password/reset',
  summary: 'Reset the password',
  body: z.object({ token: z.string().min(1).max(128), password: Password }),
  responses: { 204: NoBody },
  auth: 'public',
  ...outsideTabs,
});

/**
 * Where the session is (ADR-062): the one call the SPA makes on load and after every sign-in
 * step or workspace switch.
 */
export const SessionInfoSchema = z
  .object({
    user: z.object({ id: z.uuid(), name: z.string(), email: z.string() }),
    /** The sign-in step still to do; null once in a workspace or the console. */
    next: z
      .enum(['mfa_code', 'mfa_setup', 'password_change', 'terms', 'workspace_picker'])
      .nullable(),
    /** True when the session is in the platform console. */
    platform: z.boolean(),
    /** The workspace the session is in, or null (picker, console, before MFA). */
    workspace: z
      .object({ id: z.uuid(), name: z.string(), role: z.enum(['admin', 'member']) })
      .nullable(),
    /** That workspace's module toggles; all off when there is no workspace (PLAT-2, WEB-1). */
    modules: WorkspaceModulesSchema,
    /** The tabs the caller may open, in menu order; an admin has every one (PERM-3, PERM-4). */
    tabs: z.array(z.enum([...TICKABLE_TABS, ...ADMIN_ONLY_TABS])),
    /** The caller's permitted companies only (TEN-5), in the order of GET /companies. */
    companies: z.array(
      z.object({ id: z.uuid(), trading_name: z.string(), badge_colour: z.string() }),
    ),
    /** Those companies' connected accounts, carriers included; a disconnected one is left out. */
    channel_accounts: z.array(
      z.object({
        id: z.uuid(),
        provider: ProviderSchema,
        display_name: z.string(),
        company_id: z.uuid(),
      }),
    ),
    /** The incident banner, or null (PLAT-2, T-0504). */
    incident: IncidentSchema.nullable(),
  })
  .meta({ id: 'SessionInfo' });
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

/** The current session at any stage (ADR-062, USR-2). 401 without a live session. */
export const getSession = defineRoute({
  id: 'getSession',
  method: 'GET',
  path: '/auth/session',
  summary: 'The current session: user, step, workspace, modules and what the caller may see',
  responses: { 200: SessionInfoSchema },
  auth: 'any-session',
  ...outsideTabs,
});

/** (9) The user's workspaces, after MFA (USR-2). */
export const listMyWorkspaces = defineRoute({
  id: 'listMyWorkspaces',
  method: 'GET',
  path: '/auth/workspaces',
  summary: 'Workspaces the signed-in user belongs to',
  responses: { 200: WorkspaceListSchema },
  auth: 'signed-in',
  ...outsideTabs,
});

/** (9) Enters a workspace; the session cookie is replaced. */
export const chooseWorkspace = defineRoute({
  id: 'chooseWorkspace',
  method: 'POST',
  path: '/auth/workspace',
  summary: 'Enter a workspace',
  body: z.object({ workspaceId: z.uuid() }),
  responses: { 204: NoBody },
  auth: 'signed-in',
  ...outsideTabs,
});

/** A platform operator enters the console instead of a workspace (MFA already done). */
export const enterPlatform = defineRoute({
  id: 'enterPlatform',
  method: 'POST',
  path: '/auth/platform',
  summary: 'Enter the platform console',
  responses: { 204: NoBody },
  auth: 'signed-in',
  ...outsideTabs,
});

export const TermsSchema = z
  .object({
    /** The version to accept: the date the terms and privacy policy last changed. */
    version: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    termsUrl: z.url(),
    privacyUrl: z.url(),
  })
  .meta({ id: 'Terms' });

export const TermsAcceptedSchema = z
  .object({ next: z.enum(['workspace_picker', 'app']) })
  .meta({ id: 'TermsAccepted' });

/** The current terms and privacy policy to accept (WWW-7). */
export const getTerms = defineRoute({
  id: 'getTerms',
  method: 'GET',
  path: '/auth/terms',
  summary: 'The current terms and privacy policy',
  responses: { 200: TermsSchema },
  auth: 'signed-in',
  ...outsideTabs,
});

/** Accepts the current terms and privacy policy; logged with the version (WWW-7). */
export const acceptTerms = defineRoute({
  id: 'acceptTerms',
  method: 'POST',
  path: '/auth/terms',
  summary: 'Accept the current terms and privacy policy',
  body: z.object({ version: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  responses: { 200: TermsAcceptedSchema },
  auth: 'signed-in',
  ...outsideTabs,
});

/** Changes the password (USR-3: rules, history, minimum age). Other sessions end. */
export const changePassword = defineRoute({
  id: 'changePassword',
  method: 'POST',
  path: '/auth/password/change',
  summary: 'Change the password',
  body: z.object({ currentPassword: Password, password: Password }),
  responses: { 204: NoBody },
  auth: 'signed-in',
  ...outsideTabs,
});

/** Ends this browser's session, whatever stage it is at. */
export const signOut = defineRoute({
  id: 'signOut',
  method: 'POST',
  path: '/auth/sign-out',
  summary: 'Sign out',
  responses: { 204: NoBody },
  auth: 'public',
  ...outsideTabs,
});

/** Ends every session of the user, on every device (USR-6). */
export const signOutEverywhere = defineRoute({
  id: 'signOutEverywhere',
  method: 'POST',
  path: '/auth/sign-out-all',
  summary: 'Sign out on all devices',
  responses: { 204: NoBody },
  auth: 'signed-in',
  ...outsideTabs,
});

// ---- Open sign-up (T-0205: TEN-8) -----------------------------------------------------------------

/*
 * Only while the platform flag `public_signup` is on. While it is off the first route says so, every
 * other one here answers 404 and nothing is made: the page then shows "Request access".
 */
const SignupToken = z.string().min(16).max(128);

export const SignupStateSchema = z.object({ open: z.boolean() }).meta({ id: 'SignupState' });

/** Whether open sign-up is on. Always 200: the sign-in page asks it on every visit. */
export const getSignup = defineRoute({
  id: 'getSignup',
  method: 'GET',
  path: '/auth/signup',
  summary: 'Whether open sign-up is on',
  responses: { 200: SignupStateSchema },
  auth: 'public',
  ...outsideTabs,
});

/**
 * Asks for a sign-up link by email. Always 202 while sign-up is on: account or not, limited or not.
 * 422 for something that is not an email address.
 */
export const startSignup = defineRoute({
  id: 'startSignup',
  method: 'POST',
  path: '/auth/signup',
  summary: 'Email a sign-up link',
  body: z.object({ email: Email }),
  responses: { 202: NoBody },
  auth: 'public',
  ...outsideTabs,
});

export const SignupInfoSchema = z
  .object({
    /** The verified email: only the holder of its link gets it. */
    email: z.string(),
    expiresAt: z.iso.datetime(),
    /** True when the email has an OmniBridge sign-in: they confirm with its password. */
    existingUser: z.boolean(),
  })
  .meta({ id: 'SignupInfo' });

/** What a sign-up link is for; 404 when unknown, used or run out (24 hours). */
export const getSignupLink = defineRoute({
  id: 'getSignupLink',
  method: 'GET',
  path: '/auth/signup/:token',
  summary: 'A sign-up link',
  params: z.object({ token: SignupToken }),
  responses: { 200: SignupInfoSchema },
  auth: 'public',
  ...outsideTabs,
});

/**
 * Makes the workspace and its first admin, once per link. A new person sets their name and first
 * password (USR-3 rules); someone who has a sign-in confirms with their password. The session starts
 * at MFA (USR-4), then come the terms (WWW-7), so nobody is in the workspace before both. 404 as
 * above, 401 for a wrong password, 429 with Retry-After when limited or locked.
 */
export const completeSignup = defineRoute({
  id: 'completeSignup',
  method: 'POST',
  path: '/auth/signup/complete',
  summary: 'Make a workspace from a sign-up link',
  body: z.object({
    token: SignupToken,
    workspaceName: z.string().trim().min(1).max(200),
    /** Required for a new person (422 without it); ignored for an existing sign-in. */
    name: z.string().trim().min(1).max(200).optional(),
    password: Password,
  }),
  responses: { 200: SignInResultSchema },
  auth: 'public',
  ...outsideTabs,
});

export const authRoutes = [
  getCsrf,
  signIn,
  verifyMfa,
  useRecoveryCode,
  startMfaEnrolment,
  confirmMfaEnrolment,
  forgotPassword,
  getPasswordReset,
  resetPassword,
  getSession,
  listMyWorkspaces,
  chooseWorkspace,
  enterPlatform,
  getTerms,
  acceptTerms,
  changePassword,
  signOut,
  signOutEverywhere,
  getSignup,
  startSignup,
  getSignupLink,
  completeSignup,
] as const;
