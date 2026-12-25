import { isUuid } from './ids.ts';
import type { TenantContext } from './tenant.ts';

/**
 * The notification centre (PRD section 6, T-0501). Any module raises a notification through the
 * `Notifier` with its own bound context (the request's or the job's transaction, ADR-069 A-002),
 * so the notification commits or rolls back with the work that caused it. One notification per
 * type and linked record, updated in place (NTF-5); `resolve` clears it when its condition clears
 * (NTF-1). Nothing in a notification is free text: the title comes from the type registry, and
 * params are IDs, counts and flags only, so no buyer PII can reach it (invariant 7).
 */

export const NOTIFICATION_SEVERITIES = ['critical', 'warning', 'info'] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

/** How reliable the signal is (PRD section 6). Some types have none ("n/a"). */
export const NOTIFICATION_SIGNALS = ['native', 'derived', 'estimate'] as const;
export type NotificationSignal = (typeof NOTIFICATION_SIGNALS)[number];

export const NOTIFICATION_STATES = ['unread', 'read', 'resolved'] as const;
export type NotificationState = (typeof NOTIFICATION_STATES)[number];

/** The app's tabs (the contract's TABS without `none`); a child sees a type only with its tab. */
export const NOTIFICATION_TABS = [
  'home',
  'orders',
  'shipping',
  'stock-catalogue',
  'customer-service',
  'account-health',
  'advertising',
  'sales-profit',
  'forecasting',
  'finance',
  'reminders',
  'notes',
  'connections',
  'users',
  'settings',
  'audit-log',
] as const;
export type NotificationTab = (typeof NOTIFICATION_TABS)[number];

export interface NotificationType {
  readonly code: string;
  /** Plain English, shown in the centre and in emails. Never takes values from the record. */
  readonly title: string;
  /** Allowed severities; the first is the default. */
  readonly severities: readonly NotificationSeverity[];
  /** Allowed signals; the first is the default. Empty: the type has no signal (n/a). */
  readonly signals: readonly NotificationSignal[];
  /** `platform`: no workspace, platform admins only (NTF-2). */
  readonly scope: 'workspace' | 'platform';
  /** The tab of the linked record (workspace types only). */
  readonly tab?: NotificationTab;
  /** Where it comes from in the PRD. */
  readonly source: string;
  /** Emailed unless the user turns it off, although it is never critical: the PRD asks for it. */
  readonly emailed?: true;
}

const t = (
  code: string,
  title: string,
  severities: readonly NotificationSeverity[],
  signals: readonly NotificationSignal[],
  where: NotificationTab | 'platform',
  source: string,
): NotificationType =>
  where === 'platform'
    ? { code, title, severities, signals, scope: 'platform', source }
    : { code, title, severities, signals, scope: 'workspace', tab: where, source };

/** The PRD section 6 types (T-0501). Other modules add their own here as they raise them. */
export const NOTIFICATION_TYPES: readonly NotificationType[] = [
  t(
    'channel.auth_lost',
    'Channel authorisation lost: reconnect needed',
    ['critical'],
    ['native', 'derived'],
    'connections',
    'AMZ-12, EBAY-5, EVRI-2',
  ),
  // EBAY-5 (T-1501): warn admins 30 days before a refresh token ends.
  t(
    'channel.auth_expiring',
    'Channel authorisation ends within 30 days: reconnect',
    ['warning'],
    ['derived'],
    'connections',
    'EBAY-5',
  ),
  t(
    'channel.deletion_scheduled',
    'Data deletion scheduled for a disconnected account',
    ['critical'],
    ['derived'],
    'connections',
    'AMZ-13',
  ),
  t(
    'tracking.unconfirmed',
    'Tracking not confirmed within 4 hours',
    ['critical'],
    ['derived'],
    'shipping',
    'TRK-2',
  ),
  t(
    'health.status_changed',
    'Account status or seller level changed',
    ['critical'],
    ['native'],
    'account-health',
    'HLT-4',
  ),
  t(
    'health.band_changed',
    'Health metric changed band',
    ['warning'],
    ['native'],
    'account-health',
    'HLT-4',
  ),
  t('inventory.oversold', 'Oversold', ['critical'], ['derived'], 'stock-catalogue', 'INV-6'),
  t(
    'inventory.sync_failed',
    'Stock sync failed or drifted',
    ['warning'],
    ['derived'],
    'stock-catalogue',
    'INV-7, INV-8',
  ),
  // C7.2 (INV-10): a manual allocation reached 0; the listing stays manual until topped up.
  t(
    'inventory.allocation_used_up',
    'Manual allocation used up',
    ['info'],
    ['derived'],
    'stock-catalogue',
    'INV-10',
  ),
  // C7.3: a listing mapped to another SKU went back to Auto.
  t(
    'inventory.mode_reset',
    'Listing back to automatic stock after a remap',
    ['info'],
    ['derived'],
    'stock-catalogue',
    'INV-10',
  ),
  // EBAY-9 (T-1501): "alert at 200 revisions", before the hold at 240.
  t(
    'ebay.revisions_high',
    'eBay listing near its daily revision limit',
    ['warning'],
    ['derived'],
    'stock-catalogue',
    'EBAY-9',
  ),
  t(
    'ebay.revision_hold',
    'eBay listing held by the revision limit',
    ['warning'],
    ['derived'],
    'stock-catalogue',
    'EBAY-9',
  ),
  t(
    'ebay.api_usage_high',
    'eBay API usage above 80%',
    ['warning'],
    ['derived'],
    'platform',
    'EBAY-8',
  ),
  t('forecast.low_stock', 'Low stock: reorder', ['info'], ['derived'], 'forecasting', 'FC-2'),
  t('cs.ebay_message', 'New eBay message', ['info'], ['native'], 'customer-service', 'CS-1'),
  t('cs.amazon_message', 'New Amazon message', ['info'], ['native'], 'customer-service', 'CS-6'),
  t(
    'cs.amazon_message_refused',
    'An Amazon message could not be shown: read it in Seller Central',
    ['warning'],
    ['native'],
    'customer-service',
    'CS-6',
  ),
  t(
    'cs.negative_feedback',
    'Neutral or negative feedback',
    ['warning'],
    ['native'],
    'customer-service',
    'CS-3, CS-4',
  ),
  t(
    'orders.atoz_return',
    'Return with an A-to-z flag',
    ['warning'],
    ['native', 'estimate'],
    'orders',
    'ORD-7',
  ),
  // F-M10-end-14, -17, S5-20261124-07: the counts of the orders a poll could not store; the rest
  // of the account's orders were stored and its sync went on.
  t(
    'orders.set_aside',
    'Orders set aside: they could not be stored',
    ['warning'],
    ['derived'],
    'orders',
    'INT-5',
  ),
  // ADR-087 (M12): a same-buyer group that would take a 21st order; the rest start a new group.
  t(
    'orders.group_full',
    'Same-buyer group full: 20 orders',
    ['warning'],
    ['derived'],
    'orders',
    'ORD-9',
  ),
  // ADR-081 (M12): the buyer's address changed after the label was printed; check before dispatch.
  t(
    'shipping.address_changed',
    'Address changed after the label was printed',
    ['warning'],
    ['derived'],
    'shipping',
    'ORD-4, SHP-5',
  ),
  // ADR-090 (6): the channel cancelled an order already dispatched on its label.
  t(
    'shipping.cancelled_after_dispatch',
    'Order cancelled after dispatch: stop the parcel and void the label',
    ['warning'],
    ['native'],
    'shipping',
    'SHP-5, TRK-1',
  ),
  // PRD 7.3 (ADR-081 9): neither dispatched nor cancelled 30 days after it was placed.
  t(
    'orders.not_dispatched',
    'Order not dispatched 30 days after it was placed',
    ['warning'],
    ['derived'],
    'orders',
    'DEL-1',
  ),
  t(
    'website.delivery_failed',
    'Website calls failed after a day of retries',
    ['critical'],
    ['derived'],
    'connections',
    'WEB-5',
  ),
  // EXP-5 asks for the email as well as the notice.
  {
    ...t(
      'finance.bill_due',
      'Unpaid bill due or overdue',
      ['info', 'warning'],
      ['derived'],
      'finance',
      'EXP-5',
    ),
    emailed: true,
  },
  t(
    'finance.recurring_created',
    'Recurring expense created',
    ['info'],
    ['derived'],
    'finance',
    'REC-2',
  ),
  // T-1701: the channel's money rows that are not in pounds or could not be read, counted.
  t(
    'finance.set_aside',
    'Fees or payouts set aside: they could not be stored',
    ['warning'],
    ['derived'],
    'finance',
    'INT-5',
  ),
  t('ads.rule_changes', 'Ads rule run made changes', ['info'], ['derived'], 'advertising', 'AD-3'),
  // T-1903 (ADR-116 15): old data, too many changes, a switch, or an edit that Amazon refused.
  t('ads.rule_stopped', 'Ads rule did not run', ['warning'], ['derived'], 'advertising', 'AD-3'),
  t(
    'platform.report_failure',
    'Report or parser failure',
    ['warning'],
    ['derived'],
    'platform',
    'INT-5',
  ),
  t(
    'platform.amazon_secret_rotation',
    'Amazon client secret rotation due',
    ['critical'],
    ['derived'],
    'platform',
    'AMZ-10',
  ),
  // T-1704: without eBay's signing key no eBay fee or payout is read.
  t(
    'platform.ebay_signing_key_ends',
    'eBay signing key ends soon: make a new one',
    ['critical'],
    ['derived'],
    'platform',
    'EBAY-6',
  ),
  // AMZ-12: platform admins learn of a revoked Amazon account too (the record is its ID only).
  t(
    'platform.amazon_reauth_needed',
    'Amazon account needs re-authorisation',
    ['warning'],
    ['derived'],
    'platform',
    'AMZ-12',
  ),
  t(
    'platform.amazon_auth_limit',
    'Amazon authorisations at 20 of 25',
    ['warning'],
    ['derived'],
    'platform',
    'AMZ-2',
  ),
  t(
    'users.access_review_due',
    'Quarterly access review due',
    ['info'],
    ['derived'],
    'users',
    'USR-9',
  ),
  // For the member it is for, in the app and by email (ADR-114 7).
  { ...t('reminders.due', 'Reminder due', ['info'], [], 'reminders', 'TOOL-1'), emailed: true },
  // Security alerts (SEC-12, T-0503; severities agreed by Hashir and S1, 19 Nov 2026). Workspace
  // ones are on the Users tab, so they reach admins only; vault-wide ones are platform-level.
  t(
    'security.unusual_login',
    'Unusual sign-in activity',
    ['warning'],
    ['derived'],
    'users',
    'SEC-12, USR-5',
  ),
  t(
    'security.account_locked',
    'Sign-in locked after repeated failures',
    ['warning'],
    ['derived'],
    'users',
    'SEC-12, USR-5',
  ),
  t('security.mass_export', 'Unusually many exports', ['critical'], ['derived'], 'users', 'SEC-12'),
  t(
    'security.mass_pii_view',
    'Unusually many buyer details opened',
    ['critical'],
    ['derived'],
    'users',
    'SEC-12, DP-7',
  ),
  t(
    'security.canary_read',
    'Canary record read: possible data breach',
    ['critical'],
    ['derived'],
    'platform',
    'SEC-12',
  ),
  // Platform admins' own sign-ins (T-0507, ADR-076): platform notices, never a workspace's.
  t(
    'security.platform_unusual_login',
    'Console sign-in from a new network',
    ['critical'],
    ['derived'],
    'platform',
    'SEC-12, PLAT-1',
  ),
  t(
    'security.platform_login_failures',
    'Repeated failed sign-ins of a platform admin',
    ['warning'],
    ['derived'],
    'platform',
    'SEC-12, PLAT-1',
  ),
  t(
    'security.platform_account_locked',
    'Platform admin sign-in locked after repeated failures',
    ['warning'],
    ['derived'],
    'platform',
    'SEC-12, PLAT-1',
  ),
  t(
    'pii.erasure_failed',
    'Buyer data deletion failed: retry needed',
    ['critical'],
    ['derived'],
    'users',
    'DEL-4, DEL-5',
  ),
  // T-1501 (M04 and M05 end reports): an eBay deletion notice that matched more records than
  // one notice may queue; it answered 503 so eBay retries, and an operator must look.
  t(
    'ebay.account_deletion.too_large',
    'eBay account deletion notice too large to finish',
    ['critical'],
    ['derived'],
    'platform',
    'EBAY-2, DEL-1',
  ),
  // T-1503 (ADR-097 2): the eBay termination has a day of its 10 left with accounts not done.
  t(
    'ebay.termination_overdue',
    'eBay termination: a day left and accounts not done',
    ['critical'],
    ['derived'],
    'platform',
    'EBAY-11, DEL-1',
  ),
  t(
    'ebay.public_key_throttled',
    'eBay notification key fetches throttled',
    ['warning'],
    ['derived'],
    'platform',
    'EBAY-2',
  ),
];

const BY_CODE = new Map(NOTIFICATION_TYPES.map((x) => [x.code, x]));

/** The registered type, or undefined. */
export function notificationType(code: string): NotificationType | undefined {
  return BY_CODE.get(code);
}

const canBeCritical = (type: NotificationType) => type.severities.includes('critical');

/**
 * NTF-4: a type that can be critical is emailed by default, and so is one the PRD wants emailed
 * (EXP-5); any other type is not until the user turns it on.
 */
export function emailDefaultOn(type: NotificationType): boolean {
  return canBeCritical(type) || type.emailed === true;
}

/** The codes of the types emailed by default (NTF-4). */
export function emailDefaultOnTypes(): string[] {
  return NOTIFICATION_TYPES.filter(emailDefaultOn).map((x) => x.code);
}

/** NTF-4: critical alerts cannot be switched off for admins. */
export function emailLockedOn(type: NotificationType, role: 'admin' | 'member'): boolean {
  return role === 'admin' && canBeCritical(type);
}

/** The record a notification is about (NTF-1 "linked record"), by kind and ID. */
export interface NotificationRecord {
  /** e.g. `order`, `listing`, `channel_account`, `user`. */
  readonly kind: string;
  /** A UUID, a day or hour slot (`2026-11-19T10`), or a numeric event id. */
  readonly id: string;
}

/** IDs, counts and flags: no text, so no buyer PII can be put in a notification. */
export type NotificationParams = Readonly<Record<string, string | number | boolean>>;

export interface RaiseInput {
  readonly type: string;
  readonly record: NotificationRecord;
  /** Defaults to the type's first severity. */
  readonly severity?: NotificationSeverity;
  /** Defaults to the type's first signal. */
  readonly signal?: NotificationSignal;
  readonly companyId?: string;
  readonly channelAccountId?: string;
  /** For this member only (TOOL-1). Without it: everybody with the type's tab and the company. */
  readonly userId?: string;
  /** Values must be UUIDs, finite numbers or booleans. */
  readonly params?: NotificationParams;
}

/** A raise, checked against the registry (`checkRaise`). */
export interface CheckedRaise {
  readonly type: NotificationType;
  readonly severity: NotificationSeverity;
  readonly signal: NotificationSignal | null;
  readonly record: NotificationRecord;
  readonly companyId: string | null;
  readonly channelAccountId: string | null;
  readonly userId: string | null;
  readonly params: NotificationParams;
}

/** What a raise did: whether it is new, rose in severity or reopened (then email, T-0502). */
export interface RaiseResult {
  readonly id: string;
  readonly version: number;
  readonly created: boolean;
  readonly escalated: boolean;
  readonly reopened: boolean;
}

export class InvalidNotification extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidNotification';
  }
}

const RECORD_KIND = /^[a-z][a-z0-9_]{0,39}$/;
const RECORD_ID = /^[0-9a-zA-Z:._-]{1,64}$/;
const SLOT_ID = /^\d{4}-\d{2}-\d{2}(T\d{2}(:\d{2})?)?$/;
/** A numeric row id (an audit or vault event). */
const NUMBER_ID = /^[1-9]\d{0,18}$/;
const PARAM_KEY = /^[a-z][a-zA-Z0-9_]{0,39}$/;
const MAX_PARAMS = 20;

/**
 * Checks a raise against the registry and the no-text rule. A record id must be a UUID or a time
 * slot; a param value a UUID, a finite number or a boolean. Throws InvalidNotification.
 */
export function checkRaise(input: RaiseInput, scope: 'workspace' | 'platform'): CheckedRaise {
  const type = notificationType(input.type);
  if (type === undefined) throw new InvalidNotification(`Unknown notification type ${input.type}`);
  if (type.scope !== scope) {
    throw new InvalidNotification(`Notification type ${type.code} is ${type.scope}-level`);
  }
  const severity = input.severity ?? type.severities[0];
  if (severity === undefined || !type.severities.includes(severity)) {
    throw new InvalidNotification(`Type ${type.code} cannot be ${String(input.severity)}`);
  }
  let signal: NotificationSignal | null = null;
  if (type.signals.length > 0) {
    signal = input.signal ?? type.signals[0] ?? null;
    if (signal === null || !type.signals.includes(signal)) {
      throw new InvalidNotification(`Type ${type.code} has no ${String(input.signal)} signal`);
    }
  } else if (input.signal !== undefined) {
    throw new InvalidNotification(`Type ${type.code} has no signal`);
  }
  const { kind, id } = input.record;
  if (!RECORD_KIND.test(kind)) throw new InvalidNotification('Bad record kind');
  if (!RECORD_ID.test(id) || !(isUuid(id) || SLOT_ID.test(id) || NUMBER_ID.test(id))) {
    throw new InvalidNotification('A record id must be a UUID, a time slot or a number');
  }
  for (const [name, value] of [
    ['companyId', input.companyId],
    ['channelAccountId', input.channelAccountId],
    ['userId', input.userId],
  ] as const) {
    if (value !== undefined && !isUuid(value)) throw new InvalidNotification(`Bad ${name}`);
  }
  if (
    scope === 'platform' &&
    (input.companyId ?? input.channelAccountId ?? input.userId) !== undefined
  ) {
    throw new InvalidNotification('A platform notice has no company, channel account or member');
  }
  const params = input.params ?? {};
  const entries = Object.entries(params);
  if (entries.length > MAX_PARAMS) throw new InvalidNotification('Too many params');
  for (const [key, value] of entries) {
    if (!PARAM_KEY.test(key)) throw new InvalidNotification(`Bad param name ${key}`);
    const ok =
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && isUuid(value));
    if (!ok) throw new InvalidNotification(`Param ${key} must be a UUID, a number or a boolean`);
  }
  return {
    type,
    severity,
    signal,
    record: { kind, id },
    companyId: input.companyId ?? null,
    channelAccountId: input.channelAccountId ?? null,
    userId: input.userId ?? null,
    params: { ...params },
  };
}

/** Where notifications are kept (packages/db NotificationRepository). */
export interface NotificationStore {
  raise(ctx: TenantContext, raise: CheckedRaise, now: Date): Promise<RaiseResult>;
  resolve(
    ctx: TenantContext,
    type: string,
    record: NotificationRecord,
    now: Date,
  ): Promise<boolean>;
  /** With a context, inside its bound transaction; without one, in a statement of its own. */
  raisePlatform(ctx: TenantContext | null, raise: CheckedRaise, now: Date): Promise<RaiseResult>;
  resolvePlatform(
    ctx: TenantContext | null,
    type: string,
    record: NotificationRecord,
    now: Date,
  ): Promise<boolean>;
}

/**
 * Runs after a raise in the same bound context (T-0502 queues emails here). `ctx` is null only
 * for a platform notice raised outside any tenant transaction.
 */
export type RaiseHook = (
  ctx: TenantContext | null,
  raise: CheckedRaise,
  result: RaiseResult,
) => Promise<void>;

export interface NotifierOptions {
  store: NotificationStore;
  now?: () => Date;
  onRaised?: RaiseHook;
}

/** The one way to raise or resolve a notification (NTF-1, NTF-5). */
export class Notifier {
  readonly #store: NotificationStore;
  readonly #now: () => Date;
  readonly #onRaised: RaiseHook | undefined;

  constructor(options: NotifierOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => new Date());
    this.#onRaised = options.onRaised;
  }

  /**
   * Raises a workspace notification, or updates the open one for the same type and record. Pass
   * the caller's bound context, never a fresh one: the notification is part of that transaction.
   */
  async raise(ctx: TenantContext, input: RaiseInput): Promise<RaiseResult> {
    const checked = checkRaise(input, 'workspace');
    const result = await this.#store.raise(ctx, checked, this.#now());
    await this.#onRaised?.(ctx, checked, result);
    return result;
  }

  /** Marks it resolved when its condition has cleared (NTF-1); false when none was open. */
  async resolve(ctx: TenantContext, type: string, record: NotificationRecord): Promise<boolean> {
    if (notificationType(type)?.scope !== 'workspace') {
      throw new InvalidNotification(`Unknown workspace notification type ${type}`);
    }
    return this.#store.resolve(ctx, type, record, this.#now());
  }

  /**
   * A platform-level notice, for platform admins only (NTF-2). Pass the caller's bound context
   * when there is one, so the notice commits with its work; null runs it on its own.
   */
  async raisePlatform(ctx: TenantContext | null, input: RaiseInput): Promise<RaiseResult> {
    const checked = checkRaise(input, 'platform');
    const result = await this.#store.raisePlatform(ctx, checked, this.#now());
    await this.#onRaised?.(ctx, checked, result);
    return result;
  }

  async resolvePlatform(
    ctx: TenantContext | null,
    type: string,
    record: NotificationRecord,
  ): Promise<boolean> {
    if (notificationType(type)?.scope !== 'platform') {
      throw new InvalidNotification(`Unknown platform notification type ${type}`);
    }
    return this.#store.resolvePlatform(ctx, type, record, this.#now());
  }
}
