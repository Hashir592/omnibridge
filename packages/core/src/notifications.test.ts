import { describe, expect, it } from 'vitest';
import {
  checkRaise,
  InvalidNotification,
  NOTIFICATION_TYPES,
  Notifier,
  type CheckedRaise,
  type NotificationStore,
  type RaiseResult,
} from './notifications.ts';

const ID = '7b0c3c9e-5d0e-4a8e-9a43-6d1f5f0b2c11';
const ctx = { workspaceId: ID, companyIds: [] };

describe('notification types', () => {
  it('[NTF-1] every PRD section 6 type (and the SEC-12 security types) is registered once, with a severity and a tab or platform scope', () => {
    // 31 until T-0901 added the two INV-10 notices (allocation used up, mode reset on remap);
    // 34 with T-1101's orders set aside (F-M10-end-14, -17, S5-20261124-07); 35 with its
    // website delivery alert (WEB-5); 37 with T-1201's full group (ADR-087) and changed address
    // after a label (ADR-081); 38 with T-1202's order not dispatched in 30 days (PRD 7.3); 39 with
    // T-1501's order cancelled after dispatch (ADR-090 6); 40 with its revision alert at 200 (EBAY-9); 41 with the 30-day token warning (EBAY-5); 42 with the too-large eBay deletion notice; 43 with T-1503's
    // overdue eBay termination (EBAY-11); 44 with T-1801's Amazon re-authorisation notice for
    // platform admins (AMZ-12); 46 with T-1803's new Amazon message, and one not shown (CS-6).
    // 47 with T-1701's money rows that could not be stored (INT-5); 48 with the end of eBay's
    // signing key (T-1704); 49 with T-1903's advertising rule that did not run (AD-3).
    expect(NOTIFICATION_TYPES).toHaveLength(49);
    expect(new Set(NOTIFICATION_TYPES.map((t) => t.code)).size).toBe(49);
    expect(NOTIFICATION_TYPES.map((t) => t.code)).toEqual(
      expect.arrayContaining([
        'inventory.allocation_used_up',
        'inventory.mode_reset',
        'orders.set_aside',
        'finance.set_aside',
        'orders.group_full',
        'shipping.address_changed',
        'orders.not_dispatched',
        'shipping.cancelled_after_dispatch',
        'ebay.revisions_high',
        'channel.auth_expiring',
        'ebay.termination_overdue',
        'cs.amazon_message',
        'cs.amazon_message_refused',
        'ads.rule_stopped',
      ]),
    );
    for (const t of NOTIFICATION_TYPES) {
      expect(t.severities.length).toBeGreaterThan(0);
      expect(t.scope === 'platform' ? t.tab : typeof t.tab).toBe(
        t.scope === 'platform' ? undefined : 'string',
      );
    }
    const platform = NOTIFICATION_TYPES.filter((t) => t.scope === 'platform').map((t) => t.code);
    expect(platform.sort()).toEqual([
      'ebay.account_deletion.too_large',
      'ebay.api_usage_high',
      'ebay.public_key_throttled',
      'ebay.termination_overdue',
      'platform.amazon_auth_limit',
      'platform.amazon_reauth_needed',
      'platform.amazon_secret_rotation',
      'platform.ebay_signing_key_ends',
      'platform.report_failure',
      'security.canary_read',
      'security.platform_account_locked',
      'security.platform_login_failures',
      'security.platform_unusual_login',
    ]);
  });

  it('[NTF-1] a raise takes the type defaults and refuses unknown types, wrong scopes, severities and signals', () => {
    const raised = checkRaise(
      { type: 'inventory.oversold', record: { kind: 'sku', id: ID } },
      'workspace',
    );
    expect(raised).toMatchObject({ severity: 'critical', signal: 'derived', companyId: null });
    expect(
      checkRaise({ type: 'reminders.due', record: { kind: 'reminder', id: ID } }, 'workspace')
        .signal,
    ).toBeNull();
    const bad: [Parameters<typeof checkRaise>[0], 'workspace' | 'platform'][] = [
      [{ type: 'nope.nope', record: { kind: 'sku', id: ID } }, 'workspace'],
      [{ type: 'ebay.api_usage_high', record: { kind: 'day', id: '2026-11-19' } }, 'workspace'],
      [{ type: 'inventory.oversold', record: { kind: 'sku', id: ID } }, 'platform'],
      [
        { type: 'inventory.oversold', record: { kind: 'sku', id: ID }, severity: 'info' },
        'workspace',
      ],
      [
        { type: 'inventory.oversold', record: { kind: 'sku', id: ID }, signal: 'native' },
        'workspace',
      ],
      [
        { type: 'reminders.due', record: { kind: 'reminder', id: ID }, signal: 'derived' },
        'workspace',
      ],
      [
        { type: 'ebay.api_usage_high', record: { kind: 'day', id: '2026-11-19' }, companyId: ID },
        'platform',
      ],
    ];
    for (const [input, scope] of bad) {
      expect(() => checkRaise(input, scope)).toThrow(InvalidNotification);
    }
  });

  it('[NTF-1] a notification holds IDs, counts and flags only: no text in params or record ids', () => {
    const base = { type: 'cs.ebay_message', record: { kind: 'message', id: ID } };
    expect(
      checkRaise({ ...base, params: { count: 2, urgent: true, orderId: ID } }, 'workspace').params,
    ).toEqual({
      count: 2,
      urgent: true,
      orderId: ID,
    });
    for (const params of [
      { buyer: 'PIIMARK-Jane Doe' },
      { note: 'hello' },
      { n: Number.NaN },
      { 'bad key': 1 },
    ]) {
      expect(() => checkRaise({ ...base, params }, 'workspace')).toThrow(InvalidNotification);
    }
    for (const id of ['jane@example.test', 'PIIMARK-someone', 'buyer name', '']) {
      expect(() => checkRaise({ ...base, record: { kind: 'message', id } }, 'workspace')).toThrow(
        InvalidNotification,
      );
    }
    expect(
      checkRaise({ ...base, record: { kind: 'day', id: '2026-11-19T10' } }, 'workspace').record.id,
    ).toBe('2026-11-19T10');
  });
});

describe('Notifier', () => {
  it('[NTF-5] passes the caller context to the store and the hook, so the raise joins its transaction', async () => {
    const seen: unknown[] = [];
    const result: RaiseResult = {
      id: ID,
      version: 1,
      created: true,
      escalated: false,
      reopened: false,
    };
    const store: NotificationStore = {
      raise: (c, r: CheckedRaise) => (
        seen.push(['raise', c, r.type.code]),
        Promise.resolve(result)
      ),
      resolve: (c) => (seen.push(['resolve', c]), Promise.resolve(true)),
      raisePlatform: (c) => (seen.push(['platform', c]), Promise.resolve(result)),
      resolvePlatform: () => Promise.resolve(false),
    };
    const notifier = new Notifier({
      store,
      onRaised: (c, r) => (seen.push(['hook', c, r.type.code]), Promise.resolve()),
    });
    await notifier.raise(ctx, { type: 'inventory.oversold', record: { kind: 'sku', id: ID } });
    await notifier.resolve(ctx, 'inventory.oversold', { kind: 'sku', id: ID });
    await notifier.raisePlatform(null, {
      type: 'platform.report_failure',
      record: { kind: 'day', id: '2026-11-19' },
    });
    expect(seen).toEqual([
      ['raise', ctx, 'inventory.oversold'],
      ['hook', ctx, 'inventory.oversold'],
      ['resolve', ctx],
      ['platform', null],
      ['hook', null, 'platform.report_failure'],
    ]);
    await expect(
      notifier.resolve(ctx, 'platform.report_failure', { kind: 'day', id: '2026-11-19' }),
    ).rejects.toThrow(InvalidNotification);
  });
});
