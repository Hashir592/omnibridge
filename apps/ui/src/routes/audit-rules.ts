/**
 * How the audit log reads (AUD-1, AUD-4), kept free of React so it is unit tested. The two label
 * lists are typed against the contract, so a new action or record type fails the type check here
 * until it has a name.
 */
import { NAV } from '../app/nav.ts';
import type { AuditAction, AuditEntityType, AuditEvent, AuditFilter } from '../auth/api.ts';
import { addDays, formatUkDate, londonDayStart } from '../lib/dates.ts';
import { formatDateTime, formatPence } from '../lib/format.ts';
import { auditedCondition } from './advertising/rules.ts';
import { formatRate } from './catalogue/rules.ts';

export interface AuditSearch {
  user?: string | undefined;
  action?: AuditAction | undefined;
  record?: AuditEntityType | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

export const ACTION_LABEL: Record<AuditAction, string> = {
  'auth.login': 'Signed in',
  'auth.login_failed': 'Sign-in failed',
  'auth.locked': 'Sign-in locked',
  'auth.signed_out_everywhere': 'Signed out everywhere',
  'mfa.enrolled': 'Two-step sign-in set up',
  'mfa.reset': 'Two-step sign-in reset',
  'mfa.recovery_codes_regenerated': 'New recovery codes made',
  'user.invited': 'User invited',
  'user.invite_revoked': 'Invite taken back',
  'user.joined': 'User joined',
  'user.removed': 'User removed',
  'user.role_changed': 'Role changed',
  'user.permissions_changed': 'Permissions changed',
  'user.access_review_completed': 'Access review completed',
  'connection.added': 'Connection added',
  'connection.removed': 'Connection removed',
  'connection.reauthorised': 'Connection re-authorised',
  'shipping.settings_changed': 'Shipping settings changed',
  'shipping.costs_changed': 'Label costs changed',
  'label.voided': 'Label voided',
  'shipping.rules_changed': 'Shipping rules changed',
  'tracking.resent': 'Tracking sent again',
  'website.settings_changed': 'Website settings changed',
  'website.keys_reissued': 'Website keys reissued',
  'feedback.text_cleared': 'Feedback text deleted',
  'workspace.status_changed': 'Workspace status changed',
  'workspace.module_changed': 'Workspace module changed',
  'workspace.settings_changed': 'Workspace settings changed',
  'workspace.signed_up': 'Workspace made by sign-up',
  'workspace.setup_step_changed': 'Set-up step skipped or taken up',
  'company.added': 'Company added',
  'company.edited': 'Company edited',
  'health.thresholds_changed': 'Amazon health thresholds changed',
  'review_requests.changed': 'Amazon review requests changed',
  'ebay_conversation.viewed': 'eBay conversation viewed',
  'amazon_conversation.viewed': 'Amazon conversation viewed',
  'amazon_conversation.file_downloaded': 'File from an Amazon buyer downloaded',
  'amazon_messages.started': 'Amazon messages address created',
  'reply_templates.changed': 'Saved replies changed',
  'kill_switch.changed': 'Kill switch changed',
  'stock.adjusted': 'Stock adjusted',
  'stock.stocked_in': 'Stock added',
  'stock.stock_take_imported': 'Stock-take imported',
  'stock.buffer_changed': 'Safety buffer changed',
  'stock.allocation_changed': 'Stock allocation changed',
  'catalogue.changed': 'SKU changed',
  'cogs.changed': 'Cost price changed',
  'vat_rate.created': 'VAT rate added',
  'listing.mapped': 'Listing mapped',
  'listing.unmapped': 'Listing unmapped',
  'catalogue.imported': 'Catalogue imported',
  'order.customer_viewed': 'Customer details viewed',
  'order.notes_changed': 'Order notes changed',
  'refund.returned_to_stock': 'Refunded goods put back in stock',
  'order_group.dismissed': 'Same-buyer group dismissed',
  'order_group.member_removed': 'Order taken out of a group',
  'finance.created': 'Expense added',
  'finance.edited': 'Expense edited',
  'finance.deleted': 'Expense deleted',
  'finance.paid': 'Expense marked paid',
  'finance.company_moved': 'Expense moved to another company',
  'profit_cluster.created': 'Profit cluster added',
  'profit_cluster.changed': 'Profit cluster changed',
  'profit_cluster.deleted': 'Profit cluster deleted',
  'finance.category_created': 'Expense category added',
  'supplier.created': 'Supplier added',
  'supplier.edited': 'Supplier edited',
  'supplier.bank_details_changed': 'Supplier bank details changed',
  'recurring.created': 'Recurring entry added',
  'recurring.edited': 'Recurring entry edited',
  'employee.created': 'Employee added',
  'employee.edited': 'Employee edited',
  'payroll.created': 'Payroll record added',
  'payroll.edited': 'Payroll record edited',
  'payroll.deleted': 'Payroll record deleted',
  'note.shared': 'Note shared with the workspace',
  'note.unshared': 'Note made private again',
  'note.deleted': 'Shared note deleted',
  'finance.purged': 'Old finance records purged',
  'intercompany.created': 'Intercompany transfer recorded',
  'intercompany.edited': 'Intercompany transfer edited',
  'intercompany.deleted': 'Intercompany transfer deleted',
  'intercompany.confirmed': 'Suggested transfer confirmed',
  'intercompany.dismissed': 'Suggested transfer dismissed',
  'fee_type.decided': 'VAT of a fee type decided',
  'channel_invoice.vat_set': 'VAT total of a channel invoice set',
  'vat_quarter.locked': 'VAT quarter locked',
  'vat_quarter.unlocked': 'VAT quarter unlocked',
  'vat_cycle.confirmed': 'VAT cycle confirmed',
  'finance_settings.changed': 'Finance settings changed',
  'channel_vat.set': 'VAT of a channel account set',
  'xero_accounts.changed': 'Xero account codes changed',
  'export.created': 'Data exported',
  'audit_log.exported': 'Audit log exported',
  'deletion.run': 'Deletion run',
  'ads.changed': 'Ad changed',
  'advertising.profiles_changed': 'Amazon Ads profiles changed',
  'advertising.report_imported': 'Amazon Ads report uploaded',
  'advertising.settings_changed': 'Advertising settings changed',
  'advertising.rule_created': 'Advertising rule created',
  'advertising.rule_changed': 'Advertising rule changed',
  'advertising.rule_deleted': 'Advertising rule deleted',
  'advertising.rule_switched': 'Advertising rule switched on or off',
  'advertising.rules_ordered': 'Advertising rules put in order',
};

export const RECORD_LABEL: Record<AuditEntityType, string> = {
  user: 'User',
  invite: 'Invite',
  membership: 'Membership',
  channel_account: 'Channel account',
  workspace: 'Workspace',
  company: 'Company',
  shipment: 'Shipment',
  outbound_write: 'Channel update',
  ebay_conversation: 'eBay conversation',
  amazon_conversation: 'Amazon conversation',
  feedback: 'Feedback',
  master_sku: 'SKU',
  stock_take: 'Stock-take',
  stock_buffer: 'Safety buffer',
  listing: 'Listing',
  vat_rate: 'VAT rate',
  catalogue_import: 'Catalogue import',
  order: 'Order',
  refund: 'Refund',
  order_group: 'Same-buyer group',
  finance_record: 'Expense',
  profit_cluster: 'Profit cluster',
  expense_category: 'Expense category',
  supplier: 'Supplier',
  recurring_expense: 'Recurring entry',
  employee: 'Employee',
  payroll_record: 'Payroll record',
  note: 'Note',
  intercompany_transfer: 'Intercompany transfer',
  fee_type: 'Fee type',
  vat_quarter: 'VAT quarter',
  export: 'Export',
  audit_log: 'Audit log',
  deletion_request: 'Deletion request',
  ad_entity: 'Ad',
  ads_rule: 'Advertising rule',
  ads_profile: 'Amazon Ads profile',
};

const humanise = (key: string) =>
  key
    .replace(/[._]/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

export const isAction = (v: unknown): v is AuditAction =>
  typeof v === 'string' && Object.hasOwn(ACTION_LABEL, v);
export const isRecord = (v: unknown): v is AuditEntityType =>
  typeof v === 'string' && Object.hasOwn(RECORD_LABEL, v);

/** An event kept from before a rename still reads: its own name in words. */
export const actionLabel = (a: string): string => (isAction(a) ? ACTION_LABEL[a] : humanise(a));
export const recordLabel = (t: string): string => (isRecord(t) ? RECORD_LABEL[t] : humanise(t));

/** The URL's filters as the route's query: whole London days, the last one included. */
export function auditFilter(s: AuditSearch): AuditFilter {
  return {
    ...(s.user ? { user_id: s.user } : {}),
    ...(s.action ? { action: s.action } : {}),
    ...(s.record ? { entity_type: s.record } : {}),
    ...(s.from ? { from: londonDayStart(s.from) } : {}),
    ...(s.to ? { to: londonDayStart(addDays(s.to, 1)) } : {}),
  };
}

/** Who did it. A name is null once the person has left, and for a sign-in with an unknown email. */
export function whoText(e: Pick<AuditEvent, 'actor_kind' | 'user_id' | 'user_name'>): string {
  if (e.actor_kind === 'system') return 'OmniBridge';
  if (e.actor_kind === 'platform') return 'OmniBridge support';
  return e.user_name ?? (e.user_id === null ? 'Unknown user' : 'Former user');
}

/** Names for the ids an event carries; undefined when this user cannot see the record. */
export interface AuditNames {
  company: (id: string) => string | undefined;
  account: (id: string) => string | undefined;
  user: (id: string) => string | undefined;
}

type Value = NonNullable<AuditEvent['after']>[string];

const TAB_LABEL = new Map<string, string>(NAV.map((n) => [n.key, n.label]));

function one(field: string, v: string | number | boolean, names: AuditNames): string {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') {
    if (field.endsWith('_pence')) return formatPence(v);
    return field.endsWith('_bp') ? formatRate(v) : String(v);
  }
  if (/(^|_)company_ids?$/.test(field)) return names.company(v) ?? 'another company';
  if (field === 'channel_account_id') return names.account(v) ?? 'another account';
  if (field === 'user_id') return names.user(v) ?? 'a former user';
  if (field === 'tabs') return TAB_LABEL.get(v) ?? humanise(v);
  if (field === 'action') return actionLabel(v);
  if (field === 'entity_type') return recordLabel(v);
  if (field === 'conditions') return auditedCondition(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return formatUkDate(v);
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v)) return formatDateTime(v);
  return v;
}

export function valueText(field: string, v: Value | undefined, names: AuditNames): string {
  if (v === undefined || v === null || v === '') return 'none';
  if (!Array.isArray(v)) return one(field, v, names);
  return v.length === 0 ? 'none' : v.map((x) => one(field, x, names)).join(', ');
}

const fieldLabel = (f: string) => humanise(f.replace(/_(pence|bp|ids?)$/, ''));

export interface Change {
  field: string;
  label: string;
  /** undefined when the record was created: there was nothing before. */
  before: string | undefined;
  /** undefined when the record was deleted. */
  after: string | undefined;
}

/** The fields an event changed, in the order the server gives them (AUD-1). */
export function changes(e: Pick<AuditEvent, 'before' | 'after'>, names: AuditNames): Change[] {
  const { before, after } = e;
  const fields = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  return fields.map((f) => ({
    field: f,
    label: fieldLabel(f),
    before: before === null ? undefined : valueText(f, before[f], names),
    after: after === null ? undefined : valueText(f, after[f], names),
  }));
}

/** The values of one change: "12 → 10", "child", or "Acme (deleted)". */
export function changeValues(c: Change): string {
  if (c.before === undefined) return c.after ?? 'none';
  return c.after === undefined ? `${c.before} (deleted)` : `${c.before} → ${c.after}`;
}
