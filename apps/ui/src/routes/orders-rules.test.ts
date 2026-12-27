import { describe, expect, it } from 'vitest';
import type { OrderRow } from '../auth/api.ts';
import { buyerSearch, orderFilter, withRowGroups } from './orders-rules.ts';

const CO = '0c0a1e9d-0000-4000-8000-0000000000c1';

function row(id: string, group: OrderRow['group'] = null): OrderRow {
  return {
    id,
    provider: 'ebay',
    channel_account_id: '0c0a1e9d-0000-4000-8000-0000000000a1',
    channel_account_name: 'eBay · demo',
    company_id: CO,
    order_ref: `REF-${id}`,
    placed_at: '2026-10-19T09:00:00.000Z',
    first_sku: 'SKU-1',
    more_skus: [],
    status: 'awaiting_dispatch',
    raw_status: 'NOT_STARTED',
    item_count: 1,
    total_gross_pence: 1299,
    ship_by: '2026-10-21T09:00:00.000Z',
    shipping_status: null,
    tracking_state: null,
    flags: [],
    customer_state: 'present',
    buyer: { name: 'J. S***', postcode: 'G2' },
    group,
    same_buyer_dispatched: null,
    delivery_service: null,
  };
}

const g = (hidden = 0) => ({
  id: 'grp-1',
  size: 3,
  position: 1,
  hidden,
  warnings: [],
  earliest_ship_by: null,
});

describe('withRowGroups', () => {
  it('[ORD-9] marks the first, middle and last members of adjacent group rows', () => {
    const rows = withRowGroups([row('a'), row('b', g()), row('c', g()), row('d', g()), row('e')]);
    expect(rows.map((r) => r.rowGroup && [r.rowGroup.index, r.rowGroup.last])).toEqual([
      null,
      [0, false],
      [1, false],
      [2, true],
      null,
    ]);
  });

  it('[ORD-9] carries the hidden-member count for "+N related order not shown"', () => {
    const rows = withRowGroups([row('b', g(1)), row('c', g(1))]);
    expect(rows[0]?.rowGroup).toMatchObject({ index: 0, hidden: 1, size: 3, last: false });
  });
});

describe('orderFilter', () => {
  it('[ORD-2] the dispatch views ask for awaiting dispatch with the ship-by filter', () => {
    expect(orderFilter({ view: 'overdue' }, 'all')).toMatchObject({
      status: 'awaiting_dispatch',
      ship_by: 'overdue',
      company_id: undefined,
    });
    expect(orderFilter({ view: 'today', status: 'delivered' }, CO)).toMatchObject({
      status: 'awaiting_dispatch',
      ship_by: 'today',
      company_id: CO,
    });
  });

  it('[ORD-2] "Needs attention" asks for any flag and keeps the chosen status out', () => {
    const f = orderFilter({ view: 'attention', status: 'delivered' }, 'all');
    expect(f.any_flag).toBe('true');
    expect(f.status).toBe('delivered');
    expect(orderFilter({ view: 'all' }, 'all').any_flag).toBeUndefined();
  });

  it('[ORD-2] "Placed: Today" is today on both ends of the date range', () => {
    const f = orderFilter({ placed: 'today', from: '2026-01-01' }, 'all');
    expect(f.from).toBe(f.to);
    expect(f.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('[ORD-2] [HOME-3] a channel asks for all its accounts, with the other filters', () => {
    const f = orderFilter({ provider: 'ebay', placed: 'today' }, CO);
    expect(f).toMatchObject({ provider: 'ebay', company_id: CO, channel_account_id: undefined });
    expect(f.from).toBe(f.to);
    expect(orderFilter({}, 'all').provider).toBeUndefined();
  });

  it('[ORD-2] [ORD-5] the URL filters never carry buyer details', () => {
    const f = orderFilter({ q: 'REF-1', channel: 'acc', flag: 'oversold' }, 'all');
    expect(Object.keys(f)).not.toContain('buyer_name');
    expect(Object.keys(f)).not.toContain('buyer_postcode');
  });
});

describe('buyerSearch', () => {
  it('[ORD-2] a postcode-shaped value searches by postcode, anything else by name', () => {
    expect(buyerSearch('G2 4AB')).toEqual({ buyer_postcode: 'G2 4AB' });
    expect(buyerSearch('cf10')).toEqual({ buyer_postcode: 'cf10' });
    expect(buyerSearch('Pemberton')).toEqual({ buyer_name: 'Pemberton' });
  });

  it('[ORD-2] under two or over 100 characters is no search; a long value is a name', () => {
    expect(buyerSearch(' a ')).toBeNull();
    expect(buyerSearch('x'.repeat(101))).toBeNull();
    expect(buyerSearch('AB1 2CD EXTRA')).toEqual({ buyer_name: 'AB1 2CD EXTRA' });
  });
});
