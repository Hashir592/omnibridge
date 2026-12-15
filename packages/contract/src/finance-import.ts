/*
 * The fixed text of the supplier invoice import (IMP-2, IMP-4), shared by the server and the
 * import page. Browser-safe: no imports, so `@omnibridge/contract/client` can export it.
 */

/** IMP-3: one import holds at most this many rows. */
export const IMPORT_MAX_ROWS = 2_000;

/** IMP-2: the template's columns, in order. */
export const IMPORT_COLUMNS = [
  'company',
  'supplier',
  'supplier_vat_number',
  'invoice_number',
  'invoice_date',
  'due_date',
  'category',
  'description',
  'amount',
  'amount_includes_vat',
  'vat_rate',
  'vat_amount',
  'status',
  'paid_date',
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

/** IMP-4: the rule shown on the import page. */
export const IMPORT_PII_RULE =
  'Never paste customer details (names, addresses, emails, phone numbers) into outside AI tools.';

/** IMP-4: the ready-to-copy prompt for the outside AI tool. */
export const IMPORT_PROMPT = [
  'Read the attached supplier invoices and output one CSV table, with nothing before or after it.',
  `Use exactly these columns, in this order, as the first row: ${IMPORT_COLUMNS.join(',')}`,
  'One row per invoice. Rules:',
  '- company: the name of our company the invoice is addressed to.',
  '- supplier: the name of the business that issued the invoice.',
  '- supplier_vat_number: the supplier VAT number, or empty.',
  '- invoice_number: as printed, or empty.',
  '- invoice_date and due_date: YYYY-MM-DD; due_date empty if none is printed.',
  '- category: one of Stock purchases, Rent, Utilities, Packaging & consumables, Postage & carriage, Software & subscriptions, Professional fees, Other.',
  '- description: a few words on what was bought.',
  '- amount: the invoice total in pounds, digits and a decimal point only (for example 120.00).',
  '- amount_includes_vat: Y if amount includes VAT, otherwise N.',
  '- vat_rate: the VAT rate as a number (20, 5 or 0).',
  '- vat_amount: the VAT shown on the invoice in pounds, or empty if none is shown.',
  '- status: Paid or Unpaid; paid_date: YYYY-MM-DD when paid, otherwise empty.',
  'Put any value containing a comma in double quotes. Do not add totals or extra columns.',
  'Do not include any personal details of customers.',
].join('\n');
