import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmazonHealthRepository } from './amazon-health.ts';
import { AmazonAccountRepository } from './amazon.ts';
import { ChannelAccountRepository } from './channel-accounts.ts';
import { DeletionLog } from './deletion.ts';
import { migrateMain } from './migrate.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { Tenancy, withTenantTransaction } from './tenant.ts';

/** What the restore runbook and the drill run on a restored db-main (invariant 10). */
const REPLAY = readFileSync(
  new URL('../../../infra/backup/apply-account-deletions.sql', import.meta.url),
  'utf8',
);
const T0 = new Date('2026-12-01T09:00:00.000Z');
const DAY10 = new Date('2026-12-11T09:00:00.000Z');

const PROVIDERS = ['amazon', 'ebay'] as const;
type Provider = (typeof PROVIDERS)[number];

/** The rows of the orders of account $1. */
const ORDERS = '(SELECT id FROM app.orders WHERE channel_account_id = $1)';
const SHIPMENTS = `(SELECT shipment_id FROM app.shipment_orders WHERE order_id IN ${ORDERS})`;
const direct = 'channel_account_id = $1';

/**
 * PRD 7.3 (ADR-108): every table that reaches a channel account, on one side of the list: the rows
 * of account $1 that must go, or stay. A new table fails the guard below until it is put here, and
 * if it goes, in app.account_data_purge.
 */
const GOES: Readonly<Record<string, string>> = {
  outbound_writes: direct,
  listing_writes: `outbound_write_id IN (SELECT id FROM app.outbound_writes WHERE ${direct})`,
  movement_pushes: `outbound_write_id IN (SELECT id FROM app.outbound_writes WHERE ${direct})`,
  stock_reconciliations: direct,
  channel_stock_settings: direct,
  sync_cursors: direct,
  profit_cluster_accounts: direct,
  api_usage_daily: direct,
  channel_finance_reads: direct,
  order_groups: direct,
  order_group_exclusions: `order_a IN ${ORDERS} OR order_b IN ${ORDERS}`,
  label_batch_items: `order_id IN ${ORDERS}`,
  label_batches: `id IN (SELECT batch_id FROM app.label_batch_items WHERE order_id IN ${ORDERS})`,
  bulk_confirmations: '$1 = ANY (account_ids)',
  notifications: `${direct} OR record_id = $1::text OR record_id IN (SELECT id::text FROM app.orders
    WHERE channel_account_id = $1 UNION SELECT id::text FROM app.listings WHERE channel_account_id = $1
    UNION SELECT id::text FROM app.order_lines WHERE order_id IN ${ORDERS})`,
  oauth_states: direct,
  credentials: direct,
  amazon_rate_buckets: direct,
  amazon_health_snapshots: direct,
  amazon_feedback: direct,
  amazon_reports: direct,
  amazon_returns: direct,
  amazon_solicitations: direct,
  amazon_review_settings: direct,
  amazon_message_accounts: direct,
  amazon_conversations: direct,
  amazon_messages: direct,
  amazon_message_files: `message_id IN (SELECT id FROM app.amazon_messages WHERE ${direct})`,
  ebay_accounts: direct,
  ebay_conversations: direct,
  ebay_messages: direct,
  ebay_feedback: direct,
  ebay_standards_snapshots: direct,
  ebay_rate_limits: direct,
};
const STAYS: Readonly<Record<string, string>> = {
  orders: direct,
  order_lines: `order_id IN ${ORDERS}`,
  vat_ledger: `order_id IN ${ORDERS}`,
  refunds: `order_id IN ${ORDERS}`,
  refund_lines: `refund_id IN (SELECT id FROM app.refunds WHERE order_id IN ${ORDERS})`,
  order_status_events: `order_id IN ${ORDERS}`,
  shipments: `id IN ${SHIPMENTS}`,
  shipment_orders: `order_id IN ${ORDERS}`,
  parcels: `shipment_id IN ${SHIPMENTS}`,
  // ADR-112 (10): the fees and payouts, and the VAT totals of the channel's own invoices.
  channel_entries: direct,
  channel_payouts: direct,
  channel_invoice_vat: direct,
  // As IDs only, and only those an order line points to.
  listings: direct,
};
/** Reaches an account by a key or a column, and is not the account's data. */
const NOT_ITS_DATA: Readonly<Record<string, string>> = {
  channel_accounts: 'the archived account entry stays (PRD 7.3)',
  amazon_accounts: 'part of the account entry; its seller ID goes (AMZ-13)',
  account_deletions: 'the record of the deletion itself',
  deletion_runs: 'the record of the deletion itself',
  pii_tombstones: 'the record of the deletion itself',
  stock_movements: 'the workspace’s own stock log; it no longer names a deleted listing',
  notification_emails: 'goes with its notification (ON DELETE CASCADE)',
  notification_reads: 'goes with its notification (ON DELETE CASCADE)',
  website_connections: 'a website account only',
  website_idempotency: 'a website account only',
  channel_vat_settings: 'the company’s own choice (FIN-5); its VAT figures need it',
  // Its payouts stay, and their advert charges count once only while this is known (AD-6).
  ads_profile_sellers: 'IDs only: the Ads profile its payouts paid for; goes with the profile',
  // An Amazon Ads account has its own purge; ads-warehouse.int.test.ts proves that it is complete.
  ads_accounts: 'an Amazon Ads account only',
  ads_profiles: 'an Amazon Ads account only',
  ads_campaigns: 'an Amazon Ads account only',
  ads_ad_groups: 'an Amazon Ads account only',
  ads_targets: 'an Amazon Ads account only',
  ads_campaign_days: 'an Amazon Ads account only',
  ads_target_days: 'an Amazon Ads account only',
  ads_term_days: 'an Amazon Ads account only',
  ads_product_days: 'an Amazon Ads account only',
  ads_coverage: 'an Amazon Ads account only',
  ads_reports: 'an Amazon Ads account only',
  ads_changes: 'an Amazon Ads account only',
  ads_campaign_drafts: 'an Amazon Ads account only',
  ads_draft_parts: 'an Amazon Ads account only',
  ads_rules: 'an Amazon Ads account only',
  ads_rule_campaigns: 'an Amazon Ads account only',
  ads_rule_runs: 'an Amazon Ads account only',
  ads_rule_run_items: 'an Amazon Ads account only',
  ads_rule_budgets: 'an Amazon Ads account only',
  carrier_service_costs: 'a carrier account only',
  shipping_rules: 'a carrier account only',
};

/**
 * T-1804, T-1805 (AMZ-13, EBAY-11, DEL-3, PRD 7.3, ADR-108): an account's data in db-main, after
 * day 10 for Amazon and an eBay termination. The statutory finance subset stays and is counted;
 * everything else goes, on the day and again after a restore.
 */
describe('an account deleted from db-main (AMZ-13, EBAY-11, DEL-3)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let worker: MainDbHandle;
  let app: MainDbHandle;

  interface World {
    provider: Provider;
    ws: string;
    ctx: TenantContext;
    company: string;
    account: string;
    /** The listing an order line points to, one nothing points to, one only the stock log names. */
    ordered: string;
    spare: string;
    counted: string;
    order: string;
    /** The same buyer's second order, sent in the same parcel. */
    second: string;
    shipment: string;
    movement: string;
    /** The label request list with both orders, and any other account's put on it. */
    batch: string;
    /** The vault record of the buyer who left the feedback, by reference. */
    feedbackRef: string;
  }

  const insert = async (table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    await root.query(
      `INSERT INTO app.${table} (${keys.join(', ')})
       VALUES (${keys.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
      Object.values(row),
    );
  };

  /** A used account: at least one row in every store of its channel that reaches an account. */
  const usedAccount = async (
    provider: Provider,
    at?: Pick<World, 'ws' | 'company'> & Partial<Pick<World, 'batch'>>,
  ): Promise<World> => {
    const ws = at?.ws ?? randomUUID();
    const company = at?.company ?? randomUUID();
    const [account, carrier, sku, order, shipment, write, movement, note] = Array.from(
      { length: 8 },
      () => randomUUID(),
    ) as [string, string, string, string, string, string, string, string];
    const [ordered, spare, counted] = [randomUUID(), randomUUID(), randomUUID()];
    const [second, group, refund, line, conversation] = Array.from({ length: 5 }, () =>
      randomUUID(),
    ) as [string, string, string, string, string];
    const batch = at?.batch ?? randomUUID();
    const feedbackRef = randomUUID();
    if (at === undefined) {
      await insert('workspaces', { id: ws, name: 'Day 10' });
      await insert('companies', {
        id: company,
        workspace_id: ws,
        legal_name: 'D Ltd',
        trading_name: 'D',
        address_line1: '1 Road',
        address_city: 'Town',
        address_postcode: 'TE1 1ST',
      });
      await insert('data_keys', {
        workspace_id: ws,
        version: 1,
        kek_version: 1,
        wrapped_key: Buffer.alloc(65),
      });
    }
    for (const [id, kind] of [
      [account, provider],
      [carrier, 'evri'],
    ]) {
      await insert('channel_accounts', {
        id,
        workspace_id: ws,
        company_id: company,
        provider: kind,
        display_name: 'Account',
      });
    }
    const own = { workspace_id: ws, channel_account_id: account };
    if (provider === 'amazon') {
      await insert('amazon_accounts', {
        ...own,
        company_id: company,
        selling_partner_id: `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`,
        authorised_at: T0,
        created_at: T0,
      });
    }
    await insert('master_skus', {
      workspace_id: ws,
      id: sku,
      sku: `SKU-${sku}`,
      title: 'T',
      short_description: 's',
      created_at: T0,
      updated_at: T0,
    });
    for (const id of [ordered, spare, counted]) {
      await insert('listings', {
        ...own,
        id,
        provider,
        origin: provider,
        external_sku: `EXT-${id}`,
        external_id: `ASIN-${id}`,
        title: 'A synthetic product title',
        ...(provider === 'amazon' ? { fulfilment: 'mfn' } : { inventory_api: true }),
        channel_qty: 4,
        master_sku_id: sku,
        mapping_source: 'manual',
        mapped_at: T0,
        stock_mode: 'manual',
        manual_qty: 3,
        last_sent_qty: 4,
        discovered_at: T0,
        last_seen_at: T0,
        updated_at: T0,
      });
    }
    await insert('order_groups', {
      ...own,
      id: group,
      company_id: company,
      state: 'open',
      created_at: T0,
    });
    for (const [n, id] of [order, second].entries()) {
      await insert('orders', {
        ...own,
        id,
        company_id: company,
        provider,
        origin: provider,
        external_order_id: `O-${id}`,
        pii_subject: `${account}:O-${id}`,
        pii_ref: randomUUID(),
        order_group_id: group,
        // SHP-9: the second names the first.
        same_buyer_order_id: n === 0 ? null : order,
        status: 'dispatched',
        raw_status: 'Shipped',
        placed_at: T0,
        source_updated_at: T0,
        tax_point_date: '2026-12-01',
        goods_pence: 1200,
        gross_pence: 1200,
        stock_moves: true,
        created_at: T0,
        updated_at: T0,
      });
      await insert('order_lines', {
        workspace_id: ws,
        id: n === 0 ? line : randomUUID(),
        company_id: company,
        order_id: id,
        line_no: 1,
        external_line_id: 'L1',
        external_sku: `EXT-${ordered}`,
        listing_id: ordered,
        quantity: 1,
        unit_gross_pence: 1200,
        line_gross_pence: 1200,
        provisional_rate_bp: 2000,
        stored_unmapped: false,
        created_at: T0,
      });
    }
    const [order_a, order_b] = [order, second].sort();
    await insert('order_group_exclusions', {
      workspace_id: ws,
      order_a,
      order_b,
      company_id: company,
      kind: 'removed',
      created_at: T0,
    });
    await insert('order_status_events', {
      workspace_id: ws,
      id: randomUUID(),
      company_id: company,
      order_id: order,
      status: 'dispatched',
      raw_status: 'Shipped',
      source_at: T0,
      created_at: T0,
    });
    await insert('refunds', {
      workspace_id: ws,
      id: refund,
      company_id: company,
      order_id: order,
      external_refund_id: 'RF-1',
      refunded_at: T0,
      tax_point_date: '2026-12-01',
      amount_pence: 600,
      vat_pence: 100,
      created_at: T0,
    });
    await insert('refund_lines', {
      workspace_id: ws,
      id: randomUUID(),
      company_id: company,
      refund_id: refund,
      order_line_id: line,
      quantity: 1,
      amount_pence: 600,
    });
    for (const [kind, sign] of [
      ['sale', 2],
      ['refund', -1],
    ] as const) {
      await insert('vat_ledger', {
        workspace_id: ws,
        id: randomUUID(),
        company_id: company,
        order_id: order,
        refund_id: kind === 'refund' ? refund : null,
        entry_key: `${kind}:${order}`,
        kind,
        group_key: 'rate:2000',
        rate_bp: 2000,
        provisional: false,
        gross_pence: 600 * sign,
        vat_pence: 100 * sign,
        net_pence: 500 * sign,
        tax_point_date: '2026-12-01',
        period_date: '2026-12-01',
        created_at: T0,
      });
    }
    await insert('outbound_writes', {
      ...own,
      id: write,
      provider,
      operation: `${provider}.stock`,
      idempotency_key: `k:${write}`,
      payload: JSON.stringify({ sku: `EXT-${spare}`, quantity: 4 }),
      progress: JSON.stringify({ feed_id: 'F1' }),
      state: 'pending',
      created_at: T0,
      updated_at: T0,
    });
    await insert('listing_writes', {
      workspace_id: ws,
      outbound_write_id: write,
      listing_id: spare,
      quantity: 4,
      created_at: T0,
    });
    await insert('stock_movements', {
      workspace_id: ws,
      id: movement,
      master_sku_id: sku,
      kind: 'allocation',
      source_kind: 'allocation',
      source_id: movement,
      on_hand_change: 0,
      reserved_change: 0,
      on_hand_after: 5,
      reserved_after: 0,
      listing_id: counted,
      created_at: T0,
    });
    await insert('movement_pushes', {
      workspace_id: ws,
      movement_id: movement,
      outbound_write_id: write,
    });
    await insert('stock_reconciliations', {
      ...own,
      id: randomUUID(),
      listing_id: spare,
      channel_qty: 4,
      target: 3,
      created_at: T0,
    });
    await insert('shipments', {
      workspace_id: ws,
      id: shipment,
      company_id: company,
      carrier_account_id: carrier,
      provider: 'evri',
      service_code: 'standard',
      status: 'created',
      // A "Ship together" shipment names its group and its orders.
      group_id: group,
      idempotency_key: `group:${group}:${order}#1`,
      label_format: 'THERMAL',
      created_at: T0,
      updated_at: T0,
    });
    for (const [n, id] of [order, second].entries()) {
      await insert('shipment_orders', {
        workspace_id: ws,
        shipment_id: shipment,
        order_id: id,
        company_id: company,
        position: n + 1,
        cost_share_pence: 150,
        tracking_write_id: n === 0 ? write : null,
      });
    }
    await insert('parcels', {
      workspace_id: ws,
      id: randomUUID(),
      shipment_id: shipment,
      company_id: company,
      carrier_account_id: carrier,
      parcel_no: 1,
      client_uid: randomUUID(),
      weight_g: 500,
      state: 'created',
      barcode: 'T00EXAMPLE0001',
      created_at: T0,
      updated_at: T0,
    });
    if (at?.batch === undefined) {
      await insert('label_batches', { workspace_id: ws, id: batch, created_at: T0 });
    }
    for (const [n, id] of [order, second].entries()) {
      await insert('label_batch_items', {
        workspace_id: ws,
        batch_id: batch,
        position: (at?.batch === undefined ? 1 : 3) + n,
        order_id: id,
        company_id: company,
        shipment_id: shipment,
      });
    }
    await insert('bulk_confirmations', {
      workspace_id: ws,
      token_hash: Buffer.alloc(32, account),
      user_id: randomUUID(),
      action: 'stock_push',
      account_ids: [account, randomUUID()],
      params: '{}',
      created_at: T0,
      expires_at: DAY10,
    });
    const company_id = company;
    if (provider === 'amazon') {
      await insert('amazon_reports', { ...own, company_id, kind: 'health', read_at: T0 });
      await insert('amazon_health_snapshots', {
        ...own,
        company_id,
        day: '2026-12-01',
        account_status: 'normal',
        metrics: '{}',
        parser_version: 1,
        captured_at: T0,
      });
      await insert('amazon_feedback', {
        ...own,
        id: randomUUID(),
        company_id,
        order_ref: `O-${order.slice(0, 8)}`,
        stars: 2,
        left_on: '2026-12-01',
        comment: 'A synthetic comment',
        first_seen_at: T0,
        updated_at: T0,
      });
      await insert('amazon_returns', {
        ...own,
        id: randomUUID(),
        company_id,
        order_ref: `O-${order.slice(0, 8)}`,
        rma: 'R-1',
        requested_on: '2026-12-01',
        status: 'Approved',
        skus: '{}',
        refunded_pence: 0,
        a_to_z: false,
        first_seen_at: T0,
        updated_at: T0,
      });
      await insert('amazon_solicitations', {
        ...own,
        order_id: order,
        company_id,
        state: 'not_eligible',
        checked_at: T0,
      });
      await insert('amazon_review_settings', {
        ...own,
        company_id,
        enabled: true,
        excluded_skus: '{}',
        updated_at: T0,
      });
      await insert('amazon_message_accounts', {
        ...own,
        company_id,
        token: account.replaceAll('-', ''),
        created_at: T0,
      });
      await insert('amazon_conversations', {
        ...own,
        id: conversation,
        origin: 'amazon',
        company_id,
        order_id: order,
        last_message_at: T0,
        last_message_from: 'buyer',
        unread: 1,
        created_at: T0,
        updated_at: T0,
      });
      const message = randomUUID();
      await insert('amazon_messages', {
        ...own,
        id: message,
        origin: 'amazon',
        company_id,
        conversation_id: conversation,
        client_ref: randomUUID(),
        sender: 'seller',
        written_at: T0,
        pii_ref: randomUUID(),
        write_id: write,
      });
      await insert('amazon_message_files', {
        workspace_id: ws,
        id: randomUUID(),
        company_id,
        message_id: message,
        position: 0,
        content_type: 'image/png',
        size_bytes: 10,
        state: 'clean',
      });
      await insert('amazon_rate_buckets', {
        ...own,
        operation: 'patchListingsItem',
        rate: 5,
        burst: 5,
        tokens: 5,
        refilled_at: T0,
      });
    } else {
      await insert('ebay_accounts', {
        ...own,
        company_id,
        username: 'synthetic_seller',
        // EBAY-11 (ADR-123): eBay's own ID of the shop is on the row that goes.
        ebay_user_id: `synthetic-shop-${account}`,
      });
      await insert('ebay_conversations', {
        ...own,
        id: conversation,
        origin: 'ebay',
        company_id,
        external_id: `C-${conversation}`,
        order_id: order,
        last_message_at: T0,
        last_message_from: 'buyer',
        unread: 1,
        archived: true,
        read_write_id: write,
        archive_write_id: write,
        created_at: T0,
        updated_at: T0,
      });
      await insert('ebay_messages', {
        ...own,
        id: randomUUID(),
        origin: 'ebay',
        company_id,
        conversation_id: conversation,
        client_ref: randomUUID(),
        sender: 'seller',
        written_at: T0,
        pii_ref: randomUUID(),
        write_id: write,
      });
      await insert('ebay_feedback', {
        ...own,
        id: randomUUID(),
        origin: 'ebay',
        company_id,
        external_id: `F-${account.slice(0, 8)}`,
        rating: 'negative',
        comment: 'A synthetic comment',
        left_at: T0,
        pii_ref: feedbackRef,
        order_id: order,
        reply_text: 'A synthetic reply',
        reply_state: 'sending',
        reply_write_id: write,
        first_seen_at: T0,
        seen_at: T0,
      });
      await insert('ebay_standards_snapshots', {
        ...own,
        company_id,
        cycle: 'current',
        day: '2026-12-01',
        parser_version: 1,
        captured_at: T0,
      });
      await insert('ebay_rate_limits', {
        scope_key: account,
        channel_account_id: account,
        api_context: 'tradingapi',
        api_name: 'TradingAPI',
        resource: 'AddItem',
        time_window_s: 86400,
        '"limit"': 5000,
        remaining: 4000,
        reset_at: DAY10,
        read_at: T0,
      });
    }
    await insert('channel_stock_settings', { ...own, buffer: 2, updated_at: T0 });
    await insert('sync_cursors', { ...own, stream: 'orders.changes', updated_at: T0 });
    // T-2001: its place in a cluster of Sales & Profit.
    const cluster = randomUUID();
    await insert('profit_clusters', {
      workspace_id: own.workspace_id,
      id: cluster,
      name: `Cluster ${cluster}`,
      created_at: T0,
      updated_at: T0,
    });
    await insert('profit_cluster_accounts', { ...own, company_id: company, cluster_id: cluster });
    // T-1701: how far its money is read, one row, one payout and an invoice total.
    await insert('channel_finance_reads', {
      ...own,
      company_id: company,
      history_from: T0,
      read_to: T0,
    });
    await insert('channel_entries', {
      ...own,
      id: randomUUID(),
      company_id: company,
      transaction_ref: 'T-1',
      line: 'sale:SALE',
      revision: 1,
      kind: 'sale',
      code: 'SALE',
      payout_ref: 'P-1',
      posted_at: T0,
      posted_on: '2026-12-01',
      period_date: '2026-12-01',
      amount_pence: 1_700,
      created_at: T0,
    });
    await insert('channel_payouts', {
      ...own,
      id: randomUUID(),
      company_id: company,
      payout_ref: 'P-1',
      state: 'paid',
      net_pence: 1_700,
      opening_pence: 0,
      paid_on: '2026-12-02',
      first_seen_at: T0,
      updated_at: T0,
    });
    await insert('channel_invoice_vat', {
      ...own,
      company_id: company,
      month: '2026-12-01',
      vat_pence: 100,
      updated_at: T0,
    });
    await insert('api_usage_daily', {
      ...own,
      provider,
      api: 'listings',
      day: '2026-12-01',
      calls: 3,
      updated_at: T0,
    });
    await insert('notifications', {
      ...own,
      id: note,
      company_id: company,
      type: 'channel.auth_lost',
      severity: 'critical',
      tab: 'connections',
      record_kind: 'channel_account',
      record_id: account,
      created_at: T0,
      updated_at: T0,
    });
    // Notices about its records, which do not name the account.
    for (const [type, record_kind, record_id] of [
      ['orders.not_dispatched', 'order', order],
      ['inventory.oversold', 'order_line', line],
      ['inventory.mode_reset', 'listing', spare],
      ['inventory.sync_failed', 'listing_drift', ordered],
    ]) {
      await insert('notifications', {
        workspace_id: ws,
        id: randomUUID(),
        company_id: company,
        type,
        severity: 'warning',
        tab: 'orders',
        record_kind,
        record_id,
        created_at: T0,
        updated_at: T0,
      });
    }
    await insert('oauth_states', {
      ...own,
      state_hash: Buffer.alloc(32, account),
      user_id: randomUUID(),
      provider,
      created_at: T0,
      expires_at: new Date(T0.getTime() + 600_000),
    });
    await insert('credentials', {
      ...own,
      id: randomUUID(),
      kind: `${provider}.refresh_token`,
      slot: 'current',
      encrypted_value: Buffer.from('ciphertext'),
      key_version: 1,
    });
    return {
      provider,
      ws,
      company,
      account,
      ordered,
      spare,
      counted,
      order,
      second,
      shipment,
      movement,
      batch,
      feedbackRef,
      ctx: { workspaceId: ws, companyIds: [company] },
    };
  };

  /** Every row that reaches this account, per table of both sides. */
  const stores = async (w: World): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const [table, where] of Object.entries({ ...GOES, ...STAYS })) {
      const { rows } = await root.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.${table} WHERE ${where}`,
        [w.account],
      );
      if ((rows[0]?.n ?? 0) > 0) out[table] = rows[0]?.n ?? 0;
    }
    return out;
  };
  const one = async (sql: string, ...args: unknown[]) =>
    (await root.query<Record<string, unknown>>(sql, args)).rows[0];
  /** What comes before the purge: day 10's mark, or a started termination and an archived account. */
  const markDeleted = async (w: World) => {
    if (w.provider === 'amazon') {
      await root.query(
        `UPDATE app.amazon_accounts SET deletion_cause = 'revoked', deletion_started_at = $2,
                deleted_at = $3, selling_partner_id = NULL, checked_at = NULL
          WHERE channel_account_id = $1`,
        [w.account, T0, DAY10],
      );
      return;
    }
    await root.query(
      `INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
       VALUES ($1, $2, $1, $2::timestamptz + interval '10 days') ON CONFLICT (once) DO NOTHING`,
      [randomUUID(), T0],
    );
    // It was there when the termination started (T-1808).
    await root.query(
      'UPDATE app.channel_accounts SET created_at = $2, archived_at = $2 WHERE id = $1',
      [w.account, T0],
    );
  };
  const purge = (w: World, ctx = w.ctx, db = worker) =>
    new Tenancy(db.db).run(ctx, (c) =>
      w.provider === 'amazon'
        ? new AmazonAccountRepository(db.db, { environment: 'mock' }).purge(c, w.account, DAY10)
        : new ChannelAccountRepository(db.db).purgeEbay(c, w.account, DAY10),
    );
  const certificate = (w: World) =>
    new Tenancy(app.db).run(w.ctx, (c) => new DeletionLog(app.db).certificate(c, w.account));

  const GONE_BOTH = {
    outbound_writes: 1,
    stock_reconciliations: 1,
    listings: 2,
    channel_stock_settings: 1,
    sync_cursors: 1,
    profit_cluster_accounts: 1,
    api_usage_daily: 1,
    channel_finance_reads: 1,
    order_groups: 1,
    order_group_exclusions: 1,
    label_batches: 1,
    label_batch_items: 2,
    bulk_confirmations: 1,
    notifications: 5,
    oauth_states: 1,
    credentials: 1,
  };
  const GONE = {
    amazon: {
      ...GONE_BOTH,
      amazon_rate_buckets: 1,
      amazon_health_snapshots: 1,
      amazon_feedback: 1,
      amazon_reports: 1,
      amazon_returns: 1,
      amazon_solicitations: 1,
      amazon_review_settings: 1,
      amazon_message_accounts: 1,
      amazon_conversations: 1,
      amazon_messages: 1,
      amazon_message_files: 1,
    },
    ebay: {
      ...GONE_BOTH,
      ebay_accounts: 1,
      ebay_conversations: 1,
      ebay_messages: 1,
      ebay_feedback: 1,
      ebay_standards_snapshots: 1,
      ebay_rate_limits: 1,
    },
  };
  /** Every part of the list in PRD 7.3, counted. */
  const KEPT = {
    orders: 2,
    order_lines: 2,
    vat_ledger: 2,
    refunds: 1,
    refund_lines: 1,
    order_status_events: 1,
    shipments: 1,
    shipment_orders: 2,
    parcels: 1,
    channel_entries: 1,
    channel_payouts: 1,
    channel_invoice_vat: 1,
    listing_ids: 1,
  };
  const { listing_ids, ...KEPT_ROWS } = KEPT;
  const LEFT = { ...KEPT_ROWS, listings: listing_ids };

  /** The records that stay, as they are but for the links to what goes. */
  const records = async (w: World) => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const table of Object.keys(KEPT_ROWS)) {
      const { rows } = await root.query<{ r: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS r FROM app.${table} t WHERE ${STAYS[table] ?? ''}
          ORDER BY to_jsonb(t)::text`,
        [w.account],
      );
      out[table] = rows
        .map(({ r }) => {
          if (table === 'orders') return { ...r, order_group_id: null, same_buyer_order_id: null };
          if (table === 'shipment_orders') return { ...r, tracking_write_id: null };
          if (table === 'shipments') return { ...r, group_id: null, idempotency_key: null };
          return r;
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    return out;
  };

  /** Only the statutory subset is left of the account (PRD 7.3). */
  const expectOnlyTheSubset = async (w: World, before: Awaited<ReturnType<typeof records>>) => {
    expect(await stores(w)).toEqual(LEFT);
    // Every other column to the byte, tracking numbers and label costs included.
    expect(await records(w)).toEqual(before);
    // Its cluster held no other account: nobody could see it, and its name would stay taken.
    expect(
      await one(
        `SELECT count(*)::int AS n FROM app.profit_clusters c WHERE workspace_id = $1 AND NOT EXISTS (
           SELECT 1 FROM app.profit_cluster_accounts a WHERE a.cluster_id = c.id)`,
        w.ws,
      ),
    ).toEqual({ n: 0 });
    expect(
      await one(
        `SELECT count(*)::int AS n FROM app.orders
          WHERE channel_account_id = $1 AND order_group_id IS NOT NULL`,
        w.account,
      ),
    ).toEqual({ n: 0 });
    // The listing the lines point to: its IDs, and nothing the channel said about it.
    const listing = await one(
      'SELECT * FROM app.listings WHERE channel_account_id = $1',
      w.account,
    );
    expect(listing).toMatchObject({
      id: w.ordered,
      external_sku: `EXT-${w.ordered}`,
      external_id: `ASIN-${w.ordered}`,
      title: null,
      fulfilment: null,
      inventory_api: null,
      channel_qty: null,
      master_sku_id: null,
      stock_mode: 'auto',
      manual_qty: null,
      last_sent_qty: null,
      ended_at: DAY10,
      discovered_at: DAY10,
    });
    // The stock log is the workspace's own: the movement stays and no longer names the listing.
    expect(
      await one('SELECT kind, listing_id FROM app.stock_movements WHERE id = $1', w.movement),
    ).toEqual({ kind: 'allocation', listing_id: null });
    // The shipment stays, and names neither the group nor, in its key, the orders of one.
    expect(
      await one('SELECT group_id, idempotency_key FROM app.shipments WHERE id = $1', w.shipment),
    ).toEqual({ group_id: null, idempotency_key: `deleted:${w.shipment}` });
  };

  /** Tables that reach an account: by a foreign key, however far, or by a column of IDs. */
  const reaching = async () =>
    (
      await root.query<{ name: string }>(`
        WITH RECURSIVE reached(id) AS (
          SELECT 'app.channel_accounts'::regclass::oid
          UNION
          SELECT c.conrelid FROM pg_constraint c JOIN reached r ON c.confrelid = r.id
           WHERE c.contype = 'f')
        SELECT t.relname AS name FROM pg_class t
         WHERE t.relnamespace = 'app'::regnamespace AND t.relkind IN ('r', 'p')
           AND (t.oid IN (SELECT id FROM reached)
                OR EXISTS (SELECT 1 FROM pg_attribute a
                            WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
                              AND a.attname ~ '(^|_)(account|order|line|listing|refund|shipment|parcel|conversation|group|batch|write)_ids?$'))
         ORDER BY 1`)
    ).rows.map((r) => r.name);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
  }, 300_000);

  afterAll(async () => {
    await Promise.all([root.end(), worker.destroy(), app.destroy()]);
    await cluster.container.stop();
  });

  it('[DEL-3][AMZ-13][EBAY-11] every table that reaches an account is on one side of the list in PRD 7.3', async () => {
    const listed = [GOES, STAYS, NOT_ITS_DATA].flatMap((side) => Object.keys(side));
    expect(new Set(listed).size).toBe(listed.length);
    expect(await reaching()).toEqual([...listed.filter((t) => t !== 'label_batches')].sort());
    // A new table is found however it reaches the account: through a refund, or by IDs alone.
    await root.query(`
      CREATE TABLE app.planted_by_key (workspace_id uuid, refund uuid,
        FOREIGN KEY (workspace_id, refund) REFERENCES app.refunds (workspace_id, id));
      CREATE TABLE app.planted_by_column (workspace_id uuid, order_ids uuid[]);`);
    try {
      const unlisted = (await reaching()).filter((t) => !listed.includes(t));
      expect(unlisted).toEqual(['planted_by_column', 'planted_by_key']);
    } finally {
      await root.query('DROP TABLE app.planted_by_key, app.planted_by_column');
    }
  });

  it.each(PROVIDERS)(
    '[AMZ-13][EBAY-11][DEL-3] %s: the finance subset stays whole and is counted, and nothing else is left',
    async (provider) => {
      const w = await usedAccount(provider);
      // Its orders are on the first account's label request list too.
      const neighbour = await usedAccount(provider, w);
      const elsewhere = await usedAccount(provider);
      // The fixture reaches every store the purge names, so nothing passes by being empty.
      expect(Object.keys(await stores(w))).toEqual(
        expect.arrayContaining([...Object.keys(GONE[provider]), ...Object.keys(LEFT)]),
      );
      const [mine, next, other] = [
        await records(w),
        await stores(neighbour),
        await stores(elsewhere),
      ];
      expect((await certificate(w)).mainDb).toBeNull();

      await markDeleted(w);
      // The list still has the neighbour's requests, so the list itself stays.
      const gone = { ...GONE[provider], label_batches: 0 };
      expect(await purge(w)).toEqual(gone);
      await expectOnlyTheSubset(w, mine);
      const mainDb = { deletedAt: DAY10, deleted: gone, kept: KEPT };
      expect((await certificate(w)).mainDb).toEqual(mainDb);
      // Another account of the workspace, and another workspace, lose nothing.
      expect(await stores(neighbour)).toEqual(next);
      expect(await stores(elsewhere)).toEqual(other);

      // Again: nothing left to delete, and the first record stands.
      expect(Object.values(await purge(w)).every((n) => n === 0)).toBe(true);
      expect((await certificate(w)).mainDb).toEqual(mainDb);

      // The last account on the list takes the list with it.
      await markDeleted(neighbour);
      expect(await purge(neighbour)).toEqual(GONE[provider]);
      expect(await one('SELECT id FROM app.label_batches WHERE id = $1', w.batch)).toBeUndefined();
    },
  );

  it.each(PROVIDERS)(
    '[AMZ-13][EBAY-11][TEN-1] %s: it runs only for an account that is to be deleted, in its own workspace, as the worker',
    async (provider) => {
      const w = await usedAccount(provider);
      const before = await stores(w);
      await expect(purge(w)).rejects.toThrow('needs an');
      await markDeleted(w);
      const other = await usedAccount(provider);
      await expect(purge(w, other.ctx)).rejects.toThrow('needs an');
      await expect(purge(w, w.ctx, app)).rejects.toThrow('permission denied');
      // Neither channel's function takes the other's account, and the shared one is nobody's.
      const swapped = { ...w, provider: provider === 'amazon' ? 'ebay' : 'amazon' } as const;
      await expect(purge(swapped)).rejects.toThrow('needs an');
      await expect(
        new Tenancy(worker.db).run(w.ctx, (c) =>
          withTenantTransaction(worker.db, c, (trx) =>
            sql`SELECT app.account_data_purge(${w.account}::uuid, ${DAY10})`.execute(trx),
          ),
        ),
      ).rejects.toThrow('permission denied');
      expect(await stores(w)).toEqual(before);
    },
  );

  it('[EBAY-11] no eBay account is purged before a termination is started', async () => {
    const w = await usedAccount('ebay');
    await markDeleted(w);
    const { rows } = await root.query('DELETE FROM app.ebay_terminations RETURNING *');
    try {
      await expect(purge(w)).rejects.toThrow('needs an');
    } finally {
      for (const row of rows) await insert('ebay_terminations', row as Record<string, unknown>);
    }
  });

  it('[AMZ-13] a long history is deleted whole: the purge has its own time limit, and the job’s comes back after it', async () => {
    const w = await usedAccount('amazon');
    await markDeleted(w);
    // Deleting takes longer than any one statement of a job may.
    await root.query(`
      CREATE FUNCTION app.test_slow() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(1); RETURN OLD; END $$;
      CREATE TRIGGER test_slow BEFORE DELETE ON app.sync_cursors
        FOR EACH ROW EXECUTE FUNCTION app.test_slow();`);
    const job = createMainDb({ ...cluster.connection('ob_worker'), statement_timeout: 500 });
    try {
      const after = await new Tenancy(job.db).run(w.ctx, async (c) => {
        const amazon = new AmazonAccountRepository(job.db, { environment: 'mock' });
        expect(await amazon.purge(c, w.account, DAY10)).toEqual(GONE.amazon);
        return withTenantTransaction(job.db, c, (trx) =>
          sql<{ limit: string }>`SELECT current_setting('statement_timeout') AS limit`.execute(trx),
        );
      });
      expect(after.rows).toEqual([{ limit: '500ms' }]);
    } finally {
      await job.destroy();
      await root.query('DROP FUNCTION app.test_slow() CASCADE');
    }
  });

  it('[INV-3][DEL-3] the stock log and the record of a deletion stay append-only for the app and the worker', async () => {
    const w = await usedAccount('amazon');
    await markDeleted(w);
    await purge(w);
    for (const db of [app, worker]) {
      const run = (sql: string) => {
        const client = new pg.Client(cluster.connection(db === app ? 'ob_app' : 'ob_worker'));
        return client
          .connect()
          .then(() =>
            client.query(
              `BEGIN; SET LOCAL app.workspace_id = '${w.ws}'; SET LOCAL app.company_ids = '{${w.company}}';
               SET LOCAL app.account_purge = 'on'; ${sql}; COMMIT`,
            ),
          )
          .finally(() => client.end());
      };
      await expect(run('UPDATE app.stock_movements SET listing_id = NULL')).rejects.toThrow(
        'append-only',
      );
      await expect(run(`UPDATE app.account_deletions SET kept = '{}'`)).rejects.toThrow(
        'permission denied',
      );
      await expect(run('DELETE FROM app.account_deletions')).rejects.toThrow('permission denied');
    }
  });

  /** What the drill and the runbook do: the off-site journal into the replay, as the superuser. */
  const replay = async (lines: readonly string[]) => {
    const c = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await c.connect();
    try {
      await c.query('CREATE TEMP TABLE replay_journal (line text)');
      for (const l of lines) await c.query('INSERT INTO replay_journal VALUES ($1)', [l]);
      await c.query(REPLAY);
    } finally {
      await c.end();
    }
  };

  it.each(PROVIDERS)(
    '[DEL-2][AMZ-13][EBAY-11][AT-8] %s: a db-main restored from before the deletion has it applied again',
    async (provider) => {
      const w = await usedAccount(provider);
      const neighbour = await usedAccount(provider, { ws: w.ws, company: w.company });
      const [mine, next] = [await records(w), await stores(neighbour)];
      // The restored copy knows no clock, no termination and no deletion; only the journal does.
      const { rows: started } = await root.query('DELETE FROM app.ebay_terminations RETURNING *');
      const line = (extra: object) =>
        JSON.stringify({
          at: DAY10.toISOString(),
          workspace_id: w.ws,
          run_id: randomUUID(),
          trigger: provider === 'amazon' ? 'amazon_revocation' : 'ebay_termination',
          ...extra,
        });
      const lines = [
        line({ pii_ref: randomUUID(), channel_account_id: w.account }),
        line({ type: 'account_deleted', channel_account_id: w.account }),
        // A retried run journals its line twice.
        line({ type: 'account_deleted', channel_account_id: w.account }),
        // An account connected after the backup was taken: the copy never had it.
        line({ type: 'account_deleted', channel_account_id: randomUUID() }),
      ];
      await replay(lines);
      await expectOnlyTheSubset(w, mine);
      expect(
        await one('SELECT archived_at FROM app.channel_accounts WHERE id = $1', w.account),
      ).toEqual({ archived_at: DAY10 });
      if (provider === 'amazon') {
        expect(
          await one(
            `SELECT deleted_at, selling_partner_id FROM app.amazon_accounts
              WHERE channel_account_id = $1`,
            w.account,
          ),
        ).toEqual({ deleted_at: DAY10, selling_partner_id: null });
      }
      expect((await certificate(w)).mainDb).toEqual({
        deletedAt: DAY10,
        deleted: GONE[provider],
        kept: KEPT,
      });
      expect(await stores(neighbour)).toEqual(next);
      // Safe to run twice (docs/ops/runbooks/restore.md).
      await replay(lines);
      await expectOnlyTheSubset(w, mine);
      for (const row of started) await insert('ebay_terminations', row as Record<string, unknown>);
    },
  );

  it('[DEL-2][CS-3][AT-10] a restored db-main loses again the feedback words of a buyer eBay deleted or an erasure request named; an expired name takes no words', async () => {
    const [notice, expired, erased] = [
      await usedAccount('ebay'),
      await usedAccount('ebay'),
      await usedAccount('ebay'),
    ];
    const line = (w: World, trigger: string, ref: string) =>
      JSON.stringify({
        at: DAY10.toISOString(),
        workspace_id: w.ws,
        run_id: randomUUID(),
        trigger,
        pii_ref: ref,
        channel_account_id: w.account,
      });
    await replay([
      line(notice, 'ebay_account_deletion', notice.feedbackRef),
      line(expired, 'expiry', expired.feedbackRef),
      line(erased, 'erasure', erased.feedbackRef),
    ]);
    const words = (w: World) =>
      one(
        `SELECT rating, comment, reply_text, reply_state, text_removed_at FROM app.ebay_feedback
          WHERE channel_account_id = $1`,
        w.account,
      );
    for (const w of [notice, erased]) {
      expect(await words(w)).toEqual({
        rating: 'negative',
        comment: null,
        reply_text: null,
        reply_state: null,
        text_removed_at: DAY10,
      });
    }
    expect(await words(expired)).toMatchObject({
      comment: 'A synthetic comment',
      reply_text: 'A synthetic reply',
      text_removed_at: null,
    });
  });

  it.each(['expiry', 'ebay_account_deletion', 'erasure'])(
    '[DEL-2][SHP-9] a restored db-main loses "Same buyer as" again with either buyer record: %s (F-M21-T2104-02)',
    async (trigger) => {
      const [first, second, other] = [
        await usedAccount('ebay'),
        await usedAccount('ebay'),
        await usedAccount('ebay'),
      ];
      const link = async (w: World) =>
        (
          await root.query<{ pii_ref: string; earlier: string | null }>(
            `SELECT pii_ref, same_buyer_order_id AS earlier FROM app.orders
              WHERE channel_account_id = $1 ORDER BY (id = $2) DESC`,
            [w.account, w.order],
          )
        ).rows;
      const line = async (w: World, n: number) =>
        JSON.stringify({
          at: DAY10.toISOString(),
          workspace_id: w.ws,
          run_id: randomUUID(),
          trigger,
          pii_ref: (await link(w))[n]?.pii_ref,
          channel_account_id: w.account,
        });
      for (const w of [first, second, other]) expect((await link(w))[1]?.earlier).toBe(w.order);
      // The record of the order that is named, and of the one that names it.
      const lines = [await line(first, 0), await line(second, 1)];
      for (let i = 0; i < 2; i += 1) {
        await replay(lines);
        expect((await link(first))[1]?.earlier).toBeNull();
        expect((await link(second))[1]?.earlier).toBeNull();
        expect((await link(other))[1]?.earlier).toBe(other.order);
      }
    },
  );

  it('[DEL-2][DEL-4][CS-3] a restored db-main loses again the feedback words that an admin cleared by hand, only those', async () => {
    const both = [await usedAccount('ebay'), await usedAccount('amazon')] as const;
    const others = [await usedAccount('ebay'), await usedAccount('amazon')] as const;
    const words = async (w: World) =>
      (await one(
        `SELECT id, comment, text_removed_at FROM app.${w.provider}_feedback
          WHERE channel_account_id = $1`,
        w.account,
      )) as { id: string; comment: string | null; text_removed_at: Date | null };
    const line = async (w: World, workspace = w.ws) =>
      JSON.stringify({
        at: DAY10.toISOString(),
        workspace_id: workspace,
        type: 'feedback_text_cleared',
        provider: w.provider,
        feedback_id: (await words(w)).id,
      });
    const lines = [
      ...(await Promise.all(both.map((w) => line(w)))),
      // Another workspace's line names no feedback of this one.
      ...(await Promise.all(others.map((w) => line(w, both[0].ws)))),
      // Feedback that came after the backup is not in the copy.
      JSON.stringify({ ...JSON.parse(await line(both[0])), feedback_id: randomUUID() }),
    ];
    // Twice, as the runbook allows.
    for (let i = 0; i < 2; i += 1) await replay(lines);
    for (const w of both) {
      expect(await words(w)).toMatchObject({ comment: null, text_removed_at: DAY10 });
    }
    expect(
      await one(
        'SELECT reply_text FROM app.ebay_feedback WHERE channel_account_id = $1',
        both[0].account,
      ),
    ).toEqual({ reply_text: null });
    for (const w of others) {
      expect(await words(w)).toMatchObject({
        comment: 'A synthetic comment',
        text_removed_at: null,
      });
    }
  });

  it('[DEL-2][DEL-4][HLT-6] a restored db-main loses again the Amazon feedback comment an erasure request cleared; an expiry takes none', async () => {
    const [erased, expired] = [await usedAccount('amazon'), await usedAccount('amazon')];
    const refOf = async (w: World) =>
      (
        (await one(
          `UPDATE app.amazon_feedback f SET order_ref = o.external_order_id
             FROM app.orders o
            WHERE f.channel_account_id = $1 AND o.channel_account_id = f.channel_account_id
              AND o.pii_ref IS NOT NULL
            RETURNING o.pii_ref`,
          w.account,
        )) as { pii_ref: string }
      ).pii_ref;
    const line = async (w: World, trigger: string) =>
      JSON.stringify({
        at: DAY10.toISOString(),
        workspace_id: w.ws,
        run_id: randomUUID(),
        trigger,
        pii_ref: await refOf(w),
        channel_account_id: w.account,
      });
    const late = await usedAccount('amazon');
    const lines = [
      await line(erased, 'erasure'),
      await line(expired, 'expiry'),
      await line(late, 'erasure'),
      // A workspace opened after the backup was taken: the copy never had it.
      JSON.stringify({ ...JSON.parse(await line(late, 'erasure')), workspace_id: randomUUID() }),
    ];
    // The copy is from before this feedback came; the next daily report brings it.
    const { order_ref: orderId } = (await one(
      'DELETE FROM app.amazon_feedback WHERE channel_account_id = $1 RETURNING order_ref',
      late.account,
    )) as { order_ref: string };
    // Twice, as the runbook allows.
    for (let i = 0; i < 2; i += 1) await replay(lines);
    const words = (w: World) =>
      one(
        'SELECT stars, comment, text_removed_at FROM app.amazon_feedback WHERE channel_account_id = $1',
        w.account,
      );
    expect(await words(erased)).toEqual({ stars: '2', comment: null, text_removed_at: DAY10 });
    await new Tenancy(worker.db).run(late.ctx, (c) =>
      new AmazonHealthRepository(worker.db).storeFeedback(
        c,
        { channelAccountId: late.account, companyId: late.company },
        [{ leftOn: '2026-12-01', stars: 2, comment: 'A synthetic comment', orderId }],
        { day: '2026-12-12', now: DAY10 },
      ),
    );
    expect(await words(late)).toEqual({ stars: '2', comment: null, text_removed_at: DAY10 });
    expect(await words(expired)).toEqual({
      stars: '2',
      comment: 'A synthetic comment',
      text_removed_at: null,
    });
  });
});
