import type { BuyerSearch, OrderFilter, OrderRow } from '../auth/api.ts';
import type { RowGroup } from '../components/sameBuyer.tsx';
import { todayLondon } from '../lib/dates.ts';
import type { OrdersSearch } from './orders.tsx';

/*
 * The order list's rules (T-0318), apart from the screen so they are tested on their own:
 * the same-buyer rail from adjacent rows (ORD-9), the URL filters as the route's query (ORD-2),
 * and the buyer search box as a POST body (ORD-2, ORD-5).
 */

/** A list row with its place in a same-buyer group worked out from the adjacent rows. */
export interface OrderListRow extends OrderRow {
  rowGroup: RowGroup | null;
}

/**
 * ORD-9 / C3.3: members of a group are adjacent rows, and a page never splits a group. The rail,
 * the chip on the first row and "2 of 3" on the rest come from the rows around each one.
 */
export function withRowGroups<T extends Pick<OrderRow, 'group'>>(
  rows: readonly T[],
): Array<T & { rowGroup: RowGroup | null }> {
  return rows.map((r, i) => {
    const g = r.group;
    if (!g) return { ...r, rowGroup: null };
    let index = 0;
    while (index < i && rows[i - index - 1]?.group?.id === g.id) index += 1;
    const last = rows[i + 1]?.group?.id !== g.id;
    return { ...r, rowGroup: { id: g.id, size: g.size, index, last, hidden: g.hidden } };
  });
}

/** The filters the server takes, from the URL (ORD-2). */
export function orderFilter(s: OrdersSearch, companyId: string): OrderFilter {
  const today = todayLondon();
  return {
    company_id: companyId === 'all' ? undefined : companyId,
    channel_account_id: s.channel,
    provider: s.provider,
    status:
      s.view === 'awaiting' || s.view === 'today' || s.view === 'overdue'
        ? 'awaiting_dispatch'
        : s.status,
    ship_by: s.view === 'today' ? 'today' : s.view === 'overdue' ? 'overdue' : undefined,
    flag: s.flag,
    any_flag: s.view === 'attention' ? 'true' : undefined,
    from: s.placed === 'today' ? today : s.from,
    to: s.placed === 'today' ? today : s.to,
    q: s.q,
  };
}

/**
 * A buyer search box value as the route's body: something shaped like a UK postcode is a
 * postcode, anything else a name (ORD-2). Under 2 characters is no search.
 */
export function buyerSearch(text: string): BuyerSearch | null {
  const v = text.trim();
  if (v.length < 2) return null;
  if (v.length > 100) return null;
  return v.length <= 10 && /^[A-Za-z]{1,2}\d[A-Za-z\d]?(\s*\d[A-Za-z]{0,2})?$/.test(v)
    ? { buyer_postcode: v }
    : { buyer_name: v };
}

/** TRK-3: the least advanced of the order's tracking pushes. */
export const TRACKING_STATE: Record<NonNullable<OrderRow['tracking_state']>, string> = {
  pending: 'Tracking pending',
  sent: 'Tracking sent',
  confirmed: 'Tracking confirmed',
  failed: 'Tracking failed',
};
