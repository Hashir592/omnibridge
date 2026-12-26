/**
 * The console's rules that need no server (T-0313), kept apart so unit tests can prove them. The
 * server checks every one again: a wrong move is 409, a bad banner is 422 (PS-032, PS-033).
 */
import type { StatusMove, WorkspaceStatus } from '../../auth/api.ts';

export const SECTIONS = [
  'workspaces',
  'jobs',
  'audit',
  'usage',
  'credentials',
  'health',
  'incident',
  'secrets',
  'maintenance',
  'flags',
  'ebay-termination',
] as const;
export type Section = (typeof SECTIONS)[number];

export const isSection = (v: unknown): v is Section =>
  typeof v === 'string' && (SECTIONS as readonly string[]).includes(v);

/**
 * The status moves a workspace allows (PLAT-2). Archive is final: an archived workspace allows
 * nothing, and reactivate works from suspended only.
 */
export function allowedMoves(status: WorkspaceStatus): StatusMove[] {
  if (status === 'active') return ['suspend', 'archive'];
  if (status === 'suspended') return ['reactivate', 'archive'];
  return [];
}

export const INCIDENT_MAX = 200;

/** The banner text rule (PS-032): 1 to 200 characters after trimming, and no email address. */
export function incidentProblem(message: string): string | undefined {
  const m = message.trim();
  if (m.length === 0) return 'Write the message people will see.';
  if (m.length > INCIDENT_MAX) return `Keep it to ${String(INCIDENT_MAX)} characters.`;
  if (m.includes('@')) return 'Leave out email addresses.';
  return undefined;
}

/** "1 invite", "2 invites": a count with its word. */
export function counted(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** Share of a daily cap used, as a whole percent; null when the provider has no cap. */
export function capShare(calls: number, cap: number | null): number | null {
  if (cap === null || cap === 0) return null;
  return Math.round((calls / cap) * 100);
}

/** Whole days from now to a date, rounded down; negative once it has passed. */
export function daysUntil(iso: string, now = Date.now()): number {
  return Math.floor((Date.parse(iso) - now) / 86_400_000);
}

/** App secret names as people say them (PLAT-4); the stored name stays in the row. */
export const SECRET_LABEL: Record<string, string> = {
  'amazon.lwa_client_id': 'Amazon LWA client ID',
  'amazon.lwa_client_secret': 'Amazon LWA client secret',
  'ads.client_id': 'Amazon Ads client ID',
  'ads.client_secret': 'Amazon Ads client secret',
  'ebay.client_id': 'eBay client ID (App ID)',
  'ebay.client_secret': 'eBay client secret (Cert ID)',
  'ebay.dev_id': 'eBay developer ID',
  'ebay.verification_token': 'eBay deletion verification token',
  'ebay.signing_key': 'eBay signing key',
};

/** Why the worker could not make an eBay signing key (T-1701), in words. */
export const SIGNING_KEY_ERROR: Record<string, string> = {
  app_keys_missing: 'Set the eBay client ID and client secret first.',
  app_keys_refused: 'eBay refused the client ID or client secret. Check them, then try again.',
  ebay_refused: 'eBay refused to make a key. Check the application at eBay, then try again.',
  daily_limit: 'Today’s eBay call limit is reached. Try again tomorrow.',
};

/** RL-5: every call writes its usage row as it is made, so polling this often is real time. */
export const LIVE_POLL_MS = 15_000;

/**
 * EBAY-11: the phrase the operator types before the eBay termination starts. Exact, as the server
 * checks it (anything else is 400), so no trimming or case folding here either.
 */
export const TERMINATION_PHRASE = 'TERMINATE EBAY';

export const confirmsTermination = (typed: string): typed is typeof TERMINATION_PHRASE =>
  typed === TERMINATION_PHRASE;

/** While a termination runs, its progress is read again this often. */
export const TERMINATION_POLL_MS = 60_000;

/* ---------- setting up a client (T-0326: TEN-2, TEN-7, PLAT-2) ---------- */

export const SETUP_STEPS = ['workspace', 'companies', 'admin'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** `setup=new`, or the id of the workspace being set up. */
export const isSetup = (v: unknown): v is string =>
  typeof v === 'string' && (v === 'new' || /^[0-9a-f-]{36}$/i.test(v));

/** The steps an existing workspace still has; `companies` is the one it opens on. */
export const isLaterStep = (v: unknown): v is 'admin' => v === 'admin';

/** A limit typed by hand: empty is no limit, otherwise a whole number from 1 (TEN-10). */
export function limitOf(text: string): { ok: true; value: number | null } | { ok: false } {
  const t = text.trim();
  if (t === '') return { ok: true, value: null };
  const n = Number(t);
  return /^\d{1,6}$/.test(t) && n >= 1 ? { ok: true, value: n } : { ok: false };
}

/** Enough to catch a slip of the keyboard; the server has the last word. */
export const looksLikeEmail = (text: string): boolean =>
  text.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/.test(text);
