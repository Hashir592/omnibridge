/**
 * Mock of the real audit routes (AUD-1..4): GET /audit-events and its CSV export. Append-only:
 * there is no edit or delete route. Synthetic people and documentation-range IP addresses only.
 */
import { HttpResponse, http } from 'msw/http';
import type { AuditAction, AuditEntityType, AuditEvent } from '../auth/api.ts';
import { HOUR, rng } from './random.ts';
import { currentSession } from './session.ts';

const r = rng(2_6);

interface Kind {
  action: AuditAction;
  type: AuditEntityType;
  before?: NonNullable<AuditEvent['before']>;
  after?: NonNullable<AuditEvent['after']>;
  reason?: string;
  /** Admin-only actions (PERM-2) are always by the admin. */
  by?: 'admin' | 'system';
}

const ADMIN = { id: 'usr_1', name: 'Sam Admin' };
const PEOPLE = [ADMIN, { id: 'usr_2', name: 'Pat Packer' }, { id: 'usr_3', name: 'Alex Accounts' }];

const KINDS: Array<() => Kind> = [
  () => ({ action: 'auth.login', type: 'user' }),
  () => ({ action: 'auth.login_failed', type: 'user', after: { failure: 'password' } }),
  () => ({
    action: 'stock.adjusted',
    type: 'master_sku',
    after: { delta: -r.int(1, 9), on_hand_after: r.int(10, 90), reason_code: 'damaged' },
    reason: 'Crushed in the warehouse',
  }),
  () => ({
    action: 'cogs.changed',
    type: 'master_sku',
    before: { cogs_pence: 385, effective_from: '2026-04-01' },
    after: { cogs_pence: 410, effective_from: '2026-10-21' },
  }),
  () => ({
    action: 'finance.created',
    type: 'finance_record',
    after: { company_id: 'co_1', supplier: 'Packaging Direct', gross_pence: 34_050 },
  }),
  () => ({
    action: 'finance.company_moved',
    type: 'finance_record',
    before: { company_id: 'co_1' },
    after: { company_id: 'co_2' },
    reason: 'Booked to the wrong company',
    by: 'admin',
  }),
  () => ({
    action: 'user.permissions_changed',
    type: 'membership',
    before: { tabs: ['orders'], company_ids: ['co_1'] },
    after: { tabs: ['orders', 'shipping'], company_ids: ['co_1', 'co_2'] },
    by: 'admin',
  }),
  () => ({
    action: 'kill_switch.changed',
    type: 'channel_account',
    before: { paused: false },
    after: { paused: true },
    by: 'admin',
  }),
  () => ({
    action: 'export.created',
    type: 'export',
    after: { kind: 'orders', row_count: r.int(40, 500) },
  }),
  () => ({
    action: 'deletion.run',
    type: 'deletion_request',
    after: { kind: 'retention', row_count: r.int(1, 40) },
    by: 'system',
  }),
];

const RECORD_ID: Partial<Record<AuditEntityType, string>> = {
  user: 'usr_2',
  membership: 'usr_2',
  channel_account: 'ca_2',
};

const EVENTS: AuditEvent[] = Array.from({ length: 240 }, (_, i) => {
  const k = r.pick(KINDS)();
  const person = k.by === 'admin' ? ADMIN : r.pick(PEOPLE);
  const system = k.by === 'system';
  return {
    id: `aud_${String(i)}`,
    occurred_at: new Date(Date.now() - i * 0.9 * HOUR - r.int(0, 50) * 60_000).toISOString(),
    actor_kind: system ? ('system' as const) : ('user' as const),
    user_id: system ? null : person.id,
    user_name: system ? null : person.name,
    action: k.action,
    entity_type: k.type,
    entity_id: RECORD_ID[k.type] ?? `rec_${String(r.int(1_000, 9_999))}`,
    before: k.before ?? null,
    after: k.after ?? null,
    reason: k.reason ?? null,
    ip: system ? null : `203.0.113.${String(r.int(2, 250))}`,
  };
}).sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));

function matching(p: URLSearchParams): AuditEvent[] {
  const is = (key: string, v: string | null) => !p.get(key) || p.get(key) === v;
  const from = p.get('from');
  const to = p.get('to');
  return EVENTS.filter(
    (e) =>
      is('user_id', e.user_id) &&
      is('action', e.action) &&
      is('entity_type', e.entity_type) &&
      (!from || e.occurred_at >= from) &&
      (!to || e.occurred_at < to),
  );
}

const forbidden = () => HttpResponse.json({ code: 'forbidden' }, { status: 403 });

export const auditHandlers = [
  http.get('*/api/audit-events/export', ({ request }) => {
    if (!currentSession().user.isAdmin) return forbidden();
    const rows = matching(new URL(request.url).searchParams);
    const csv = [
      'occurred_at,user,action',
      ...rows.map((e) => `${e.occurred_at},${e.user_name ?? ''},${e.action}`),
    ];
    return new HttpResponse(csv.join('\r\n'), { headers: { 'content-type': 'text/csv' } });
  }),
  http.get('*/api/audit-events', ({ request }) => {
    if (!currentSession().user.isAdmin) return forbidden();
    const p = new URL(request.url).searchParams;
    const rows = matching(p);
    const start = Number(p.get('cursor') ?? 0);
    const limit = Number(p.get('limit') ?? 50);
    return HttpResponse.json({
      items: rows.slice(start, start + limit),
      next_cursor: start + limit < rows.length ? String(start + limit) : null,
    });
  }),
];
