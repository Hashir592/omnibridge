import type { components } from '@omnibridge/contract/client';
import type { PageSize } from '../../lib/paging.ts';

export type Entry = components['schemas']['PlatformAuditEvent'];
export interface AuditSearch {
  page?: number;
  size?: PageSize;
  from?: string;
  to?: string;
  user_id?: string;
  workspace_id?: string;
  action?: string;
  result?: Entry['result'];
}

export const validId = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

/** Only the platform audit query fields may be carried through a shared link. */
export function auditSearch(s: Record<string, unknown>): AuditSearch {
  const out: AuditSearch = {};
  const page = Number(s.page);
  if (Number.isInteger(page) && page > 1 && page <= 500) out.page = page;
  const size = Number(s.size);
  if (size === 20 || size === 100) out.size = size;
  for (const k of ['from', 'to'] as const) {
    const day = s[k];
    if (
      typeof day === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(Date.parse(day)) &&
      new Date(day).toISOString().startsWith(day)
    )
      out[k] = day;
  }
  if (validId(s.user_id)) out.user_id = s.user_id;
  if (validId(s.workspace_id)) out.workspace_id = s.workspace_id;
  if (
    typeof s.action === 'string' &&
    s.action.length <= 64 &&
    /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(s.action)
  )
    out.action = s.action;
  if (s.result === 'done' || s.result === 'refused') out.result = s.result;
  return out;
}
