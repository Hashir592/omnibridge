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

/** The stores of app.amazon_account_purge, in the certificate's words and order (AMZ-13). */
const DELETED: readonly (readonly [string, string])[] = [
  ['listings', 'Listings'],
  ['outbound_writes', 'Stock and tracking updates sent to the channel, with their content'],
  ['stock_reconciliations', 'Nightly stock comparisons'],
  ['channel_stock_settings', 'Stock settings of the account'],
  ['sync_cursors', 'Sync positions'],
  ['amazon_rate_buckets', 'Request-rate counters'],
  ['api_usage_daily', 'Daily API usage counts'],
  ['amazon_health_snapshots', 'Account health readings'],
  ['amazon_feedback', 'Seller feedback'],
  ['amazon_reports', 'Report positions'],
  ['amazon_returns', 'Returns'],
  ['amazon_solicitations', 'Review request results'],
  ['amazon_review_settings', 'Review request settings'],
  ['notifications', 'Notifications about the account'],
  ['oauth_states', 'Unfinished authorisations'],
  ['credentials', 'Access tokens'],
];
const KEPT: readonly (readonly [string, string])[] = [
  ['orders', 'Order records, with no buyer data'],
  ['order_lines', 'Order lines'],
  ['listing_ids', 'Listings those lines point to, as IDs only'],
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

function mainDbLines(d: MainDbDeletion): string[] {
  return [
    '',
    `Account data deleted from the main database: ${LONDON.format(d.deletedAt)} (London time)`,
    ...counts(d.deleted, DELETED),
    '  Seller ID: deleted',
    'Main-database backups age out within 14 days.',
    '',
    'What stays, as the finance records the law requires:',
    ...counts(d.kept, KEPT),
    "The workspace's own stock log and audit log also stay. They hold no buyer data.",
  ];
}

/**
 * The deletion certificate as plain text (DEL-3): the account, how many buyer records were deleted
 * for it, every run aimed at it and, for an Amazon account after day 10, what went from the main
 * database per store and what stays (AMZ-13). IDs, times and counts only: nothing deleted is quoted.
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
  if (cert.mainDb !== null) lines.push(...mainDbLines(cert.mainDb));
  return `${lines.join('\n')}\n`;
}
