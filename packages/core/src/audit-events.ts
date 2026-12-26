/**
 * The audit event catalogue (AUD-2): every kind of event the audit log can hold, what it is
 * about, and which fields its before/after values may carry. A field that is not listed can never
 * be written (AUD-3), so buyer PII cannot reach the log by accident. Later modules write these
 * events through the audit writer in packages/db; a new kind of event is added here first.
 */
export interface AuditEventSpec {
  /** What the event is about, e.g. `channel_account`; stored as the entity type. */
  readonly entityType: string;
  /** The only before/after fields allowed; never a buyer field (AUD-3). */
  readonly fields: readonly string[];
  /** The user must type a reason (AUD-1), e.g. unlocking a filed VAT quarter (VQ-3). */
  readonly reasonRequired: boolean;
  /** A finance event (AUD-3): kept 6 years. Everything is kept 6 years today (PRD default). */
  readonly finance: boolean;
}

function spec(
  entityType: string,
  fields: readonly string[],
  extra: Partial<Pick<AuditEventSpec, 'reasonRequired' | 'finance'>> = {},
): AuditEventSpec {
  return {
    entityType,
    fields,
    reasonRequired: extra.reasonRequired ?? false,
    finance: extra.finance ?? false,
  };
}

/** A finance record's fields (FIN-3). `date` is the invoice date; `attachment` a file's name. */
const FINANCE_FIELDS = [
  'company_id',
  'supplier',
  'category',
  'date',
  'due_date',
  'net_pence',
  'vat_pence',
  'gross_pence',
  'vat_rate_bp',
  'vat_edited',
  'invoice_number',
  'supplier_vat_number',
  'status',
  'paid_date',
  'notes',
  'carrier_invoice',
  'ad_invoice',
  'attachment',
] as const;

/** An advertising rule (T-1903): `conditions` and `schedule` as short texts of their own codes. */
const ADS_RULE_FIELDS = [
  'profile_id',
  'applies_to',
  'campaign_ids',
  'conditions',
  'lookback_days',
  'action',
  'percent_bp',
  'amount_pence',
  'schedule',
  'max_change_bp',
  'min_bid_pence',
  'max_bid_pence',
  'version',
] as const;

const TRANSFER_FIELDS = [
  'from_company_id',
  'to_company_id',
  'type',
  'date',
  'description',
  'lines',
  'net_pence',
  'vat_pence',
  'version',
] as const;

const RECURRING_FIELDS = [
  'company_id',
  'supplier',
  'category',
  'net_pence',
  'vat_pence',
  'gross_pence',
  'vat_rate_bp',
  'vat_edited',
  'invoice_number',
  'supplier_vat_number',
  'notes',
  'carrier_invoice',
  'ad_invoice',
  'frequency',
  'start_date',
  'end_date',
  'due_after_days',
  'auto_paid',
  'state',
] as const;

const EMPLOYEE_FIELDS = [
  'company_id',
  'name',
  'reference',
  'role',
  'work_mode',
  'start_date',
  'end_date',
  'active',
] as const;

const PAYROLL_FIELDS = [
  'company_id',
  'employee_id',
  'month',
  'payment_date',
  'total_cost_pence',
  'net_paid_pence',
  'provider_reference',
] as const;

export const AUDIT_EVENTS = {
  // Sign-in and MFA (USR-4, USR-5, USR-6), written by T-0203.
  'auth.login': spec('user', []),
  'auth.login_failed': spec('user', ['failure']),
  'auth.locked': spec('user', ['locked_until']),
  'auth.signed_out_everywhere': spec('user', []),
  'mfa.enrolled': spec('user', []),
  'mfa.reset': spec('user', []),
  'mfa.recovery_codes_regenerated': spec('user', []),
  // Users and permissions (USR-1, USR-8, PERM-1 to PERM-7), written by T-0204.
  'user.invited': spec('invite', ['role', 'tabs', 'company_ids', 'expires_at']),
  'user.invite_revoked': spec('invite', []),
  'user.joined': spec('membership', ['role']),
  'user.removed': spec('membership', ['role']),
  'user.role_changed': spec('membership', ['role']),
  'user.permissions_changed': spec('membership', ['tabs', 'company_ids']),
  'user.access_review_completed': spec('membership', []),
  // Channel and carrier connections (M07, M12).
  'connection.added': spec('channel_account', ['provider', 'company_id', 'display_name']),
  'connection.removed': spec('channel_account', ['provider', 'company_id', 'display_name']),
  'connection.reauthorised': spec('channel_account', ['provider', 'expires_at']),
  // Shipping (T-1201: SHP-4, SHP-5, SHP-7): settings, label costs and voided labels.
  'shipping.settings_changed': spec('workspace', [
    'auto_dispatch_on_label',
    'label_format',
    'packaging_allowance_g',
    'packing_slip_enabled',
    'tracking_hold_minutes',
  ]),
  // `costs`: each service with its pence and VAT rate; `rules`: each rule in order, as text.
  'shipping.costs_changed': spec('channel_account', ['service_count', 'costs']),
  'label.voided': spec('shipment', ['order_count']),
  // T-1202: the ordered rules (SHP-3) and an admin's re-send of a dead-lettered push (TRK-2).
  'shipping.rules_changed': spec('workspace', ['rule_count', 'rules']),
  'tracking.resent': spec('outbound_write', ['operation']),
  // Amazon review requests (T-1802, CS-5).
  'review_requests.changed': spec('channel_account', ['enabled', 'excluded_sku_count']),
  // eBay messages (T-1502, CS-1): who opened a conversation's text (never a word of it), and the
  // saved replies by number.
  'ebay_conversation.viewed': spec('ebay_conversation', []),
  'reply_templates.changed': spec('workspace', ['template_count']),
  // Amazon buyer messages (T-1803, CS-6): who opened a conversation or a file of it, and who made an
  // account's inbound address. Never a word, a file name or the address.
  'amazon_conversation.viewed': spec('amazon_conversation', []),
  'amazon_conversation.file_downloaded': spec('amazon_conversation', []),
  'amazon_messages.started': spec('channel_account', []),
  // Amazon health (T-1802, HLT-1): each metric as "amber / red".
  'health.thresholds_changed': spec('workspace', [
    'order_defect_rate',
    'late_shipment_rate',
    'cancel_rate',
    'valid_tracking_rate',
    'policy_violations',
  ]),
  // The website connector (T-1101, WEB-1): never a key, only that one changed.
  'website.settings_changed': spec('channel_account', ['base_url', 'outbound_key_changed']),
  'website.keys_reissued': spec('channel_account', ['keys_issued_at']),
  // T-2101 (DEL-4): the words of one feedback, cleared by hand. Never the words.
  'feedback.text_cleared': spec('feedback', ['provider']),
  // The platform console (PLAT-2, T-0504): a platform admin changed the workspace.
  'workspace.status_changed': spec('workspace', ['status']),
  'workspace.module_changed': spec('workspace', ['module', 'enabled']),
  // An admin's workspace settings (T-0902, ORD-9).
  'workspace.settings_changed': spec('workspace', ['group_midnight_grace_hours']),
  // T-0205: a workspace that its first admin made at open sign-up (TEN-8), and the wizard (TEN-9).
  'workspace.signed_up': spec('workspace', []),
  'workspace.setup_step_changed': spec('workspace', ['step', 'skipped']),
  // An admin adds a company (TEN-9, T-0205), or edits one (TEN-2, T-1804). `registered_office` is the company's own address, line
  // by line; never a buyer's.
  'company.added': spec('company', [
    'legal_name',
    'trading_name',
    'company_number',
    'vat_number',
    'registered_office',
    'badge_colour',
  ]),
  'company.edited': spec('company', [
    'legal_name',
    'trading_name',
    'company_number',
    'vat_number',
    'registered_office',
    'badge_colour',
  ]),
  // Kill switch (invariant 13).
  // SAFE-2 (T-0702): one account's automated writes paused or resumed.
  'kill_switch.changed': spec('channel_account', ['paused']),
  // Stock (INV-4): a manual adjustment needs a reason.
  'stock.adjusted': spec('master_sku', ['delta', 'on_hand_after', 'reason_code'], {
    reasonRequired: true,
  }),
  // Stock (T-0901): stock-in, a stock-take import (one row), safety buffers (INV-2) and manual
  // allocation (INV-10, C7.2: every mode change and number).
  'stock.stocked_in': spec('master_sku', ['quantity', 'on_hand_after']),
  'stock.stock_take_imported': spec('stock_take', ['row_count']),
  'stock.buffer_changed': spec('stock_buffer', ['channel_account_id', 'listing_id', 'buffer']),
  'stock.allocation_changed': spec('listing', ['mode', 'manual_qty']),
  // Catalogue and COGS (T-0801). A SKU's create and edit, its VAT-type history (CAT-2) and
  // COGS (CAT-4); a VAT rate (admins); a listing's mapping (CAT-5); a CSV import, as one row.
  'catalogue.changed': spec('master_sku', [
    'sku',
    'title',
    'status',
    'active',
    'bundle_component_id',
    'pack_size',
    'vat_type',
    'vat_effective_from',
  ]),
  'cogs.changed': spec('master_sku', ['cogs_pence', 'effective_from']),
  'vat_rate.created': spec('vat_rate', ['vat_type', 'rate_bp', 'effective_from']),
  'listing.mapped': spec('listing', ['master_sku_id', 'source']),
  'listing.unmapped': spec('listing', ['master_sku_id']),
  'catalogue.imported': spec('catalogue_import', ['kind', 'row_count']),
  // Orders (T-1002). A full view of the buyer's details (ORD-5: user, order, time; never a value),
  // a notes edit (never the text) and the same-buyer group actions, which need a reason (C3.3,
  // ADR-057).
  'order.customer_viewed': spec('order', []),
  'order.notes_changed': spec('order', []),
  // INV-3 (T-0902): the goods of a refund put back in stock, by ID and number of units.
  'refund.returned_to_stock': spec('refund', ['order_id', 'units']),
  'order_group.dismissed': spec('order_group', ['member_count'], { reasonRequired: true }),
  'order_group.member_removed': spec('order_group', ['order_id', 'member_count'], {
    reasonRequired: true,
  }),
  // Shared notes (T-1401, TOOL-2): by ID, never the title or the text. A private note has no event.
  'note.shared': spec('note', []),
  'note.unshared': spec('note', []),
  'note.deleted': spec('note', ['author_id']),
  // Finance (M16, M17): every create, edit and delete; moving a cost to another company needs a
  // reason (EXP-4).
  'finance.created': spec('finance_record', FINANCE_FIELDS, { finance: true }),
  'finance.edited': spec('finance_record', FINANCE_FIELDS, { finance: true }),
  'finance.deleted': spec('finance_record', FINANCE_FIELDS, { finance: true }),
  'finance.paid': spec('finance_record', FINANCE_FIELDS, { finance: true }),
  'finance.company_moved': spec('finance_record', ['company_id'], {
    finance: true,
    reasonRequired: true,
  }),
  // T-2001 (PRF-3): the clusters of Sales & Profit.
  'profit_cluster.created': spec('profit_cluster', ['name', 'channel_account_ids']),
  'profit_cluster.changed': spec('profit_cluster', ['name', 'channel_account_ids']),
  'profit_cluster.deleted': spec('profit_cluster', ['name', 'channel_account_ids']),
  // T-1601 (EXP-2, EXP-3): suppliers and categories. Bank details are never a value here, only
  // whether a supplier has them.
  'finance.category_created': spec('expense_category', ['name'], { finance: true }),
  'supplier.created': spec('supplier', ['name', 'vat_number'], { finance: true }),
  'supplier.edited': spec('supplier', ['name', 'vat_number'], { finance: true }),
  'supplier.bank_details_changed': spec('supplier', ['has_bank_details'], { finance: true }),
  // T-1601 (REC-1 to REC-3): recurring templates; the entries they make are finance.created.
  'recurring.created': spec('recurring_expense', RECURRING_FIELDS, { finance: true }),
  'recurring.edited': spec('recurring_expense', RECURRING_FIELDS, { finance: true }),
  // T-1601 (PAY-1, PAY-2): staff records. Only what PAY-1 and PAY-2 list; PAY-3 data has no field.
  'employee.created': spec('employee', EMPLOYEE_FIELDS, { finance: true }),
  'employee.edited': spec('employee', EMPLOYEE_FIELDS, { finance: true }),
  'payroll.created': spec('payroll_record', PAYROLL_FIELDS, { finance: true }),
  'payroll.edited': spec('payroll_record', PAYROLL_FIELDS, { finance: true }),
  'payroll.deleted': spec('payroll_record', PAYROLL_FIELDS, { finance: true }),
  // T-1601 (EXP-6, PAY-6): what the daily purge deleted after 6 years, in counts only.
  'finance.purged': spec('workspace', ['expenses', 'payroll_records', 'employees', 'files'], {
    finance: true,
  }),
  // Intercompany transfers (ICT-4): edit and delete need a typed reason. The lines stay in the
  // transfer's own history.
  'intercompany.created': spec('intercompany_transfer', TRANSFER_FIELDS, { finance: true }),
  'intercompany.edited': spec('intercompany_transfer', TRANSFER_FIELDS, {
    finance: true,
    reasonRequired: true,
  }),
  'intercompany.deleted': spec('intercompany_transfer', ['version'], {
    finance: true,
    reasonRequired: true,
  }),
  'intercompany.confirmed': spec('intercompany_transfer', ['version'], { finance: true }),
  'intercompany.dismissed': spec('intercompany_transfer', ['version'], { finance: true }),
  // T-1701 (FEE-2, ADR-112 4 and 5): how a fee type's VAT is treated, and the channel's own total.
  'fee_type.decided': spec('fee_type', ['code', 'treatment', 'amount_includes_vat'], {
    finance: true,
  }),
  'channel_invoice.vat_set': spec('channel_account', ['company_id', 'month', 'vat_pence'], {
    finance: true,
  }),
  // VAT quarters (VQ-3): unlocking needs a reason.
  'vat_quarter.locked': spec('vat_quarter', ['company_id', 'period', 'settlement_pence'], {
    finance: true,
  }),
  'vat_quarter.unlocked': spec('vat_quarter', ['company_id', 'period'], {
    finance: true,
    reasonRequired: true,
  }),
  // T-1702: the VAT cycle (VQ-1), the finance settings (PL-2, ICT-5, XP-2), who accounts for the VAT
  // on an account's sales (FIN-5) and the Xero codes, each as "line: code".
  'vat_cycle.confirmed': spec('company', ['cycle', 'confirmed'], { finance: true }),
  'finance_settings.changed': spec(
    'workspace',
    ['cost_basis', 'stock_recharge_suggestions', 'xero_journals'],
    { finance: true },
  ),
  'channel_vat.set': spec('channel_account', ['accounting', 'since', 'next'], { finance: true }),
  'xero_accounts.changed': spec('company', ['codes'], { finance: true }),
  // Exports, including the audit log's own (AUD-4).
  'export.created': spec('export', ['kind', 'row_count']),
  'audit_log.exported': spec('audit_log', [
    'user_id',
    'action',
    'entity_type',
    'entity_id',
    'from',
    'to',
    'row_count',
  ]),
  // Deletions run by the deletion service (invariant 8).
  'deletion.run': spec('deletion_request', ['kind', 'row_count']),
  // T-1902 (AD-2): one edit, as it was asked for; its own row in app.ads_changes has the result.
  'ads.changed': spec('ad_entity', [
    'kind',
    'campaign_id',
    'state',
    'match_type',
    'bid_pence',
    'budget_pence',
    // T-1903: the rule that made it.
    'rule_id',
  ]),
  // T-1903 (AD-3): the advertising rules. A name is a person's own words, so it is not kept here.
  'advertising.rule_created': spec('ads_rule', ADS_RULE_FIELDS),
  'advertising.rule_changed': spec('ads_rule', ADS_RULE_FIELDS),
  'advertising.rule_deleted': spec('ads_rule', ADS_RULE_FIELDS),
  'advertising.rule_switched': spec('ads_rule', ['on', 'version']),
  'advertising.rules_ordered': spec('ads_profile', ['rule_ids']),
  // T-1901 (ADS-2): Amazon's IDs of the profiles an Ads account is read for.
  'advertising.profiles_changed': spec('channel_account', ['profile_ids']),
  // T-1902 (ADS-5): a console report uploaded for a company; its days and rows, no figures.
  'advertising.report_imported': spec('company', ['report', 'from', 'to', 'row_count']),
  // T-1901 (AD-4, AD-5): the workspace's advertising settings.
  'advertising.settings_changed': spec('workspace', [
    'negative_min_spend_pence',
    'negative_days',
    'provisional_days',
    'rule_wait_days',
    'rule_max_changes',
  ]),
} as const satisfies Record<string, AuditEventSpec>;

export type AuditAction = keyof typeof AUDIT_EVENTS;

export const AUDIT_ACTIONS = Object.keys(AUDIT_EVENTS) as [AuditAction, ...AuditAction[]];

/** Every entity type of the catalogue, once each. */
export const AUDIT_ENTITY_TYPES = [
  ...new Set(Object.values(AUDIT_EVENTS).map((event: AuditEventSpec) => event.entityType)),
] as [string, ...string[]];

export function isAuditAction(value: string): value is AuditAction {
  return Object.hasOwn(AUDIT_EVENTS, value);
}

/** A before/after value: a scalar, or a list of scalars (e.g. ticked tabs). */
export type AuditValue = string | number | boolean | null | (string | number)[];

export type AuditValues = Record<string, AuditValue>;

/** A before/after value the catalogue does not allow; the event is refused, never trimmed. */
export class AuditValueRejected extends Error {
  constructor(action: string, field: string, why: string) {
    super(`Audit event ${action}: field "${field}" ${why}`);
    this.name = 'AuditValueRejected';
  }
}

/** The prefix of synthetic PII in fixtures; the marker scan looks for it (AT-9). */
export const PII_MARKER = 'PIIMARK-';

const MAX_TEXT = 500;

function checkValue(action: string, field: string, value: unknown): AuditValue {
  const scalar = (v: unknown): v is string | number | boolean | null =>
    v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);
  const text = (v: unknown) => (typeof v === 'string' ? [v] : []);
  let values: unknown[];
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === 'string' || Number.isFinite(v))) {
      throw new AuditValueRejected(action, field, 'must be a list of strings or numbers');
    }
    values = value;
  } else if (scalar(value)) {
    values = [value];
  } else {
    throw new AuditValueRejected(action, field, 'must be a scalar or a list of scalars');
  }
  for (const s of values.flatMap(text)) {
    if (s.length > MAX_TEXT) throw new AuditValueRejected(action, field, 'is too long');
    if (s.includes(PII_MARKER)) throw new AuditValueRejected(action, field, 'carries PII');
  }
  return value as AuditValue;
}

/** A text cut to what one value may be, between two characters. */
const cutText = (text: string) => {
  let out = '';
  for (const char of text) {
    if (out.length + char.length >= MAX_TEXT) break;
    out += char;
  }
  return `${out}…`;
};

/** What two lists may take of the 8 KB that the database allows for each side of an entry (0010). */
const MAX_LIST_BYTES = 5_500;

/**
 * Two lists of texts for the two sides of an entry (AUD-1). Whole when they fit; else only the places
 * where they differ, as many as fit, and then how many more there are.
 */
export function auditTexts(
  before: readonly string[],
  after: readonly string[],
): { before: string[]; after: string[] } {
  const short = (list: readonly string[]) =>
    list.map((t) => (t.length <= MAX_TEXT ? t : cutText(t)));
  const size = (text: string) => new TextEncoder().encode(text).length + 8;
  const fits = (list: readonly string[]) =>
    list.reduce((sum, t) => sum + size(t), 0) <= MAX_LIST_BYTES;
  const [b, a] = [short(before), short(after)];
  if (fits(b) && fits(a)) return { before: b, after: a };
  const cut = (list: string[]) => {
    if (fits(list)) return list;
    let kept = 0;
    // Room for the last line, which says how many are left out.
    for (let used = 50; used + size(list[kept] ?? '') <= MAX_LIST_BYTES; kept += 1) {
      used += size(list[kept] ?? '');
    }
    return [...list.slice(0, kept), `… and ${String(list.length - kept)} more`];
  };
  return {
    before: cut(b.filter((t, i) => t !== a[i])),
    after: cut(a.filter((t, i) => t !== b[i])),
  };
}

/**
 * The before/after pair to store for an event (AUD-1, AUD-3): only the catalogue's fields for
 * this action, and of those only the ones that changed. Every field given must be in the
 * catalogue: an unknown field (say a buyer's name) throws, it is never silently dropped. A create
 * passes `before` null, a delete `after` null.
 */
export function auditDiff(
  action: AuditAction,
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>> | null,
): { before: AuditValues | null; after: AuditValues | null } {
  const allowed: readonly string[] = AUDIT_EVENTS[action].fields;
  const check = (values: Readonly<Record<string, unknown>> | null) => {
    if (values === null) return null;
    const out: Record<string, AuditValue> = {};
    for (const [field, value] of Object.entries(values)) {
      if (!allowed.includes(field)) {
        throw new AuditValueRejected(action, field, 'is not in the audit catalogue');
      }
      if (value !== undefined) out[field] = checkValue(action, field, value);
    }
    return out;
  };
  const b = check(before);
  const a = check(after);
  if (b === null || a === null) return { before: b, after: a };
  const same = (x: AuditValue | undefined, y: AuditValue | undefined) =>
    JSON.stringify(x) === JSON.stringify(y);
  const changed = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(
    (field) => !same(b[field], a[field]),
  );
  const pick = (values: Record<string, AuditValue>) =>
    Object.fromEntries(changed.filter((f) => f in values).map((f) => [f, values[f] ?? null]));
  return { before: pick(b), after: pick(a) };
}
