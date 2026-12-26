import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../auth/api.ts';
import {
  actionLabel,
  auditFilter,
  changeValues,
  changes,
  isAction,
  whoText,
  type AuditNames,
} from './audit-rules.ts';

const names: AuditNames = {
  company: (id) => (id === 'c1' ? 'Northfield Trading' : undefined),
  account: (id) => (id === 'a1' ? 'eBay shop' : undefined),
  user: () => undefined,
};
const read = (before: AuditEvent['before'], after: AuditEvent['after']) =>
  changes({ before, after }, names).map((c) => `${c.label}: ${changeValues(c)}`);

describe('the audit log in words', () => {
  it('[AUD-4] filters by whole London days, the last day included', () => {
    expect(auditFilter({ from: '2026-12-01', to: '2026-12-15' })).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-16T00:00:00.000Z',
    });
    // Summer time: the London day starts at 23:00 UTC the day before. The clocks change on
    // 25/10/2026, so that day starts in summer time and the next one does not.
    expect(auditFilter({ from: '2026-07-01' }).from).toBe('2026-06-30T23:00:00.000Z');
    expect(auditFilter({ from: '2026-10-25', to: '2026-10-25' })).toEqual({
      from: '2026-10-24T23:00:00.000Z',
      to: '2026-10-26T00:00:00.000Z',
    });
    expect(auditFilter({})).toEqual({});
  });

  it('[AUD-1] shows before and after with names, money and dates a person can read', () => {
    expect(read({ company_id: 'c1' }, { company_id: 'c2' })).toEqual([
      'Company: Northfield Trading → another company',
    ]);
    expect(read({ cogs_pence: 385 }, { cogs_pence: 410 })).toEqual(['Cogs: £3.85 → £4.10']);
    expect(read({ tabs: [] }, { tabs: ['orders', 'stock-catalogue'] })).toEqual([
      'Tabs: none → Orders, Stock & Catalogue',
    ]);
    expect(read(null, { due_date: '2026-10-21', paused: false })).toEqual([
      'Due date: 21/10/2026',
      'Paused: No',
    ]);
    expect(read({ name: 'Acme' }, null)).toEqual(['Name: Acme (deleted)']);
    expect(read(null, null)).toEqual([]);
  });

  it('[AUD-1] says who did it, also when the person has left or OmniBridge did it', () => {
    const who = (actor_kind: AuditEvent['actor_kind'], user_id: string | null, n: string | null) =>
      whoText({ actor_kind, user_id, user_name: n });
    expect(who('user', 'u1', 'Alex')).toBe('Alex');
    expect(who('user', 'u1', null)).toBe('Former user');
    expect(who('user', null, null)).toBe('Unknown user');
    expect(who('system', null, null)).toBe('OmniBridge');
  });

  it('[AUD-2] an action with no label yet still reads, and is no filter', () => {
    expect(actionLabel('stock.adjusted')).toBe('Stock adjusted');
    expect(actionLabel('old_thing.was_done')).toBe('Old thing was done');
    expect(isAction('old_thing.was_done')).toBe(false);
    expect(isAction('toString')).toBe(false);
  });

  it('[AD-3] [AUD-1] the conditions of an advertising rule read in their own units', () => {
    const now = ['acos above 4000', 'spend at_least 1500', 'clicks at_least 20', 'roas below 250'];
    expect(read(null, { conditions: now })).toEqual([
      'Conditions: ACOS above 40%, Spend at least £15.00, Clicks at least 20, ROAS below 2.50',
    ]);
    // A text it does not know stays as it is.
    expect(read(null, { conditions: ['margin above 3', 'acos above'] })).toEqual([
      'Conditions: margin above 3, acos above',
    ]);
  });
});
