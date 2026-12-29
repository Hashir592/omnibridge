import type { DeletionCertificate, MainDbDeletion } from '@omnibridge/db';

/** UK date and time for the certificate, in Europe/London (units rule: DD/MM/YYYY). */
const LONDON = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** The stores app.account_data_purge deletes, in the certificate's words and order (PRD 7.3). */
const DELETED: readonly (readonly [string, string])[] = [
  ['listings', 'Listings'],
  ['outbound_writes', 'Stock and tracking updates sent to the channel, with their content'],
  ['stock_reconciliations', 'Nightly stock comparisons'],
  ['channel_stock_settings', 'Stock settings of the account'],
  ['order_groups', 'Same-buyer groups'],
  ['order_group_exclusions', 'Orders kept apart from a same-buyer group'],
  ['label_batches', 'Label request lists'],
  ['label_batch_items', 'Orders on label request lists'],
  ['bulk_confirmations', 'Bulk-change previews'],
  ['sync_cursors', 'Sync positions'],
  ['amazon_rate_buckets', 'Request-rate counters'],
  ['api_usage_daily', 'Daily API usage counts'],
  ['channel_finance_reads', 'Fee and payout read positions'],
  ['amazon_health_snapshots', 'Account health readings'],
  ['amazon_feedback', 'Seller feedback'],
  ['amazon_reports', 'Report positions'],
  ['amazon_returns', 'Returns'],
  ['amazon_solicitations', 'Review request results'],
  ['amazon_review_settings', 'Review request settings'],
  ['amazon_messages', 'Buyer messages'],
  ['amazon_message_files', 'Files buyers sent'],
  ['amazon_conversations', 'Conversations with buyers'],
  ['amazon_message_accounts', 'The address for buyer messages'],
  ['ebay_messages', 'Messages'],
  ['ebay_conversations', 'Conversations'],
  ['ebay_feedback', 'Buyer feedback'],
  ['ebay_standards_snapshots', 'Seller standards readings'],
  ['ebay_accounts', 'eBay seller details, with the seller’s username and eBay ID'],
  ['ebay_rate_limits', 'eBay request limits'],
  ['notifications', 'Notifications about the account and its records'],
  ['oauth_states', 'Unfinished authorisations'],
  ['ads_profiles', 'Amazon Ads profiles'],
  ['ads_campaigns', 'Advertising campaigns'],
  ['ads_ad_groups', 'Ad groups'],
  ['ads_targets', 'Keywords and other targets'],
  ['ads_campaign_days', 'Daily campaign figures'],
  ['ads_target_days', 'Daily keyword and target figures'],
  ['ads_term_days', 'Daily search term figures'],
  ['ads_product_days', 'Daily advertised product figures'],
  ['ads_coverage', 'Which advertising days are held'],
  ['ads_reports', 'Advertising reports still to read'],
  ['ads_changes', 'Advertising edits and their results'],
  ['ads_campaign_drafts', 'New campaigns made in OmniBridge'],
  ['ads_draft_parts', 'Products and keywords of those new campaigns'],
  ['ads_rules', 'Advertising rules'],
  ['ads_rule_campaigns', 'Campaigns those rules are for'],
  ['ads_rule_runs', 'Runs of those rules'],
  ['ads_rule_run_items', 'What each run looked at and changed'],
  ['ads_rule_budgets', 'Usual budgets to put back'],
  ['credentials', 'Access tokens'],
];
/** What the same store also holds for an eBay account (CS-1, CS-3). */
const EBAY_WRITES =
  'Stock and tracking updates, replies and message marks sent to eBay, with their content';
/** The statutory finance subset, in the words of PRD 7.3. */
const KEPT: readonly (readonly [string, string])[] = [
  ['orders', 'Order records'],
  ['order_lines', 'Order lines'],
  ['vat_ledger', 'VAT ledger entries'],
  ['refunds', 'Refunds'],
  ['refund_lines', 'Refund lines'],
  ['order_status_events', 'Status history of the orders, entries'],
  ['shipments', 'Shipments, with their label costs'],
  ['shipment_orders', 'Orders in those shipments'],
  ['parcels', 'Parcels, with their tracking numbers'],
  ['channel_entries', 'Fees, sales and refunds as the channel booked them'],
  ['channel_payouts', 'Payouts'],
  ['channel_invoice_vat', 'VAT totals of the channel’s own invoices'],
  ['listing_ids', 'Listings those order lines point to, as IDs only'],
];

/** A store this list does not name yet is still counted, under its own name. */
function counts(
  values: Readonly<Record<string, number>>,
  labels: readonly (readonly [string, string])[],
): string[] {
  const named = new Map(labels);
  const keys = [...named.keys(), ...Object.keys(values).filter((k) => !named.has(k))];
  return keys.flatMap((k) => {
    const n = values[k];
    return n === undefined ? [] : [`  ${named.get(k) ?? k}: ${String(n)}`];
  });
}

/** What went from the main database and what stays, for one account (DEL-3, PRD 7.3). */
export function mainDbLines(d: MainDbDeletion, provider: string): string[] {
  return [
    '',
    `Account data deleted from the main database: ${LONDON.format(d.deletedAt)} (London time)`,
    ...counts(
      d.deleted,
      provider === 'ebay' ? [...DELETED, ['outbound_writes', EBAY_WRITES]] : DELETED,
    ),
    ...(provider === 'amazon' ? ['  Seller ID: deleted'] : []),
    'Main-database backups age out within 14 days.',
    '',
    ...(provider === 'amazon_ads'
      ? []
      : [
          'What stays, as the finance records the law requires. None of it holds buyer data:',
          ...counts(d.kept, KEPT),
        ]),
    "The archived account entry, the workspace's own stock log and audit log, and the records of",
    'this deletion also stay. Everything else of the account was deleted.',
  ];
}

/**
 * The deletion certificate as plain text (DEL-3): the account, how many buyer records were deleted
 * for it, every run aimed at it and, once its data was deleted (Amazon's day 10, an eBay
 * termination), what went from the main database per store and what stays (AMZ-13, EBAY-11). IDs,
 * times and counts only: nothing deleted is quoted.
 */
export function deletionCertificateText(cert: DeletionCertificate, provider: string): string {
  const lines = [
    'OmniBridge deletion certificate',
    '',
    `Channel account: ${cert.channelAccountId} (${provider})`,
    `Buyer records deleted for this account: ${String(cert.recordsDeleted)}`,
    'Deletion is a hard delete in the PII store, followed by VACUUM; each deleted record is',
    'tombstoned in three places and re-deleted after any restore. Backups age out within 30 days.',
    '',
    'Runs for this account (London time):',
  ];
  if (cert.runs.length === 0) lines.push('  none');
  for (const run of cert.runs) {
    lines.push(
      `  ${LONDON.format(run.finishedAt)}  ${run.trigger}  records: ${String(run.recordsDeleted)}  run: ${run.id}`,
    );
  }
  if (cert.mainDb !== null) lines.push(...mainDbLines(cert.mainDb, provider));
  return `${lines.join('\n')}\n`;
}
