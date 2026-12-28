import type { Entry } from './audit-rules.ts';

export const ACTIONS: Record<string, string> = {
  'platform.console_entered': 'Opened the platform console',
  'workspace.created': 'Created a workspace',
  'company.created': 'Created a company for a workspace',
  'workspace.first_admin_invited': 'Invited the first admin of a workspace',
  'workspace.suspended': 'Suspended a workspace',
  'workspace.reactivated': 'Reactivated a workspace',
  'workspace.archived': 'Archived a workspace',
  'workspace.status_changed': 'Changed the workspace status',
  'workspace.module_changed': 'Changed a workspace module',
  'workspace.invites_revoked': 'Withdrew workspace invitations',
  'platform.flag_changed': 'Changed a platform setting',
  'platform.maintenance_changed': 'Changed maintenance mode',
  'platform.incident_set': 'Set an incident banner',
  'platform.incident_cleared': 'Cleared the incident banner',
  'platform.ebay_termination_started': 'Started eBay termination',
  'job.redriven': 'Retried a failed job',
  'app_secret.set': 'Set an app secret',
  'app_secret.promoted': 'Made the next app secret current',
  'ebay_signing_key.requested': 'Requested an eBay signing key',
  'ebay_signing_key.made': 'Created an eBay signing key',
  'operator.added': 'Added an operator',
  'operator.removed': 'Removed an operator',
  'operator.link_created': 'Created an operator sign-in link',
  'operator.refused': 'Refused an operator command',
};
const names: Record<string, string> = {
  normal_user: 'This is a workspace user',
  already_operator: 'Already an operator',
  not_operator: 'Not an operator',
  add: 'Add an operator',
  remove: 'Remove an operator',
  'new-link': 'Create a sign-in link',
  public_signup: 'Public sign-up',
  advertising: 'Amazon Ads',
  website_connector: 'Website connector',
  two_step_cleared: 'Two-step sign-in cleared',
  ended: 'Invitations withdrawn',
  length: 'Characters',
  job_id: 'Job ID',
  invite_id: 'Invitation ID',
  company_id: 'Company ID',
  termination_id: 'Termination ID',
  request_id: 'Request ID',
  type: 'Job type',
  name: 'App secret',
  slot: 'Secret slot',
  by: 'By',
  enabled: 'Enabled',
};
export function words(value: string) {
  if (Object.hasOwn(names, value)) return names[value] ?? value;
  const plain = value.replace(/[._-]+/g, ' ').replace(/\bebay\b/gi, 'eBay');
  return plain.startsWith('eBay') ? plain : plain.charAt(0).toUpperCase() + plain.slice(1);
}
export const actionLabel = (action: string) =>
  ACTIONS[action] ?? 'Recorded an action on the platform';
export function detailValue(key: string, v: Entry['details'][string]) {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number' || key.endsWith('_id')) return String(v);
  return words(v);
}
export function target(e: Entry) {
  if (e.workspace) return e.workspace.name ?? e.workspace.id;
  const d = e.details;
  if (typeof d.command === 'string') return words(d.command);
  if (typeof d.name === 'string') return words(d.name);
  if (typeof d.type === 'string') return words(d.type);
  if (typeof d.flag === 'string') return words(d.flag);
  return e.action.startsWith('operator.') ? 'Operator' : 'Platform';
}
