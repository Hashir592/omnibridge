import { parseCsv, type CsvRow } from './csv.ts';
import { parsePounds, pence, type Pence } from './money.ts';
import { parseDay } from './time.ts';

/*
 * The daily reports a seller downloads from the Amazon Ads console, as CSV text (ADS-5). Pure:
 * what is stored, and whether the days may be replaced, is the caller's. Nothing is guessed: a cell
 * that cannot be read is an error with its line, and a cell that looks like a formula is text.
 */

export type AdsCsvReport = 'campaigns' | 'targets' | 'search_terms' | 'products';

/** One thing on one day. A name the report does not have is null. */
export interface AdsCsvRow {
  /** YYYY-MM-DD. */
  day: string;
  campaign: string;
  adGroup: string | null;
  target: string | null;
  /** Null: not a keyword. */
  matchType: 'exact' | 'phrase' | 'broad' | null;
  searchTerm: string | null;
  asin: string | null;
  sku: string | null;
  impressions: number;
  clicks: number;
  spend: Pence;
  orders: number;
  /** Null: this report has no column for units. It does not mean 0. */
  units: number | null;
  sales: Pence;
}

export type AdsCsvErrorCode =
  // The file (line 1).
  | 'csv_invalid'
  | 'rows_missing'
  | 'column_missing'
  /** Two columns for the same figure, such as 7 and 14 day sales. */
  | 'column_repeated'
  /** No Date column: the report was made as a summary of its period. */
  | 'not_daily'
  /** Its columns are of none of the four reports. */
  | 'report_unknown'
  // A row.
  /** More or fewer cells than the header. */
  | 'row_broken'
  | 'required'
  | 'too_long'
  | 'date_invalid'
  /** After today: the file is not what the console gave. */
  | 'date_in_future'
  | 'number_invalid'
  | 'amount_invalid'
  | 'not_gbp'
  /** Neither a Currency column nor the amount says that it is pounds. */
  | 'currency_missing';

export interface AdsCsvError {
  line: number;
  code: AdsCsvErrorCode;
  /** The column's name in the file, in small letters. */
  column: string | null;
}

export interface AdsCsvReading {
  /** Null when the columns do not say. */
  report: AdsCsvReport | null;
  /** Lines with data, and how many of them are without an error. */
  lines: number;
  valid: number;
  /** The valid lines; those about the same thing on the same day are added up. */
  rows: AdsCsvRow[];
  /** At most ADS_CSV_ERRORS_MAX. Unless it is empty, nothing of the file may be stored. */
  errors: AdsCsvError[];
}

export const ADS_CSV_ERRORS_MAX = 200;

const attributed = (figure: string) => [`7 day total ${figure}`, `14 day total ${figure}`];
/**
 * Every header name that is accepted, in small letters. Verify live: Amazon's documents do not list
 * the console's headers. "Clicks only" columns are left out on purpose: the API's figures for
 * Sponsored Brands and Display count views too.
 */
const HEADERS = {
  date: ['date'],
  currency: ['currency'],
  campaign: ['campaign name', 'campaign'],
  adGroup: ['ad group name', 'ad group'],
  target: ['targeting', 'target'],
  matchType: ['match type'],
  searchTerm: ['customer search term', 'search term'],
  asin: ['advertised asin'],
  sku: ['advertised sku'],
  impressions: ['impressions'],
  clicks: ['clicks'],
  spend: ['spend', 'cost'],
  orders: [...attributed('orders (#)'), ...attributed('orders')],
  sales: attributed('sales'),
  units: [...attributed('units (#)'), ...attributed('units')],
} as const satisfies Record<string, readonly string[]>;
type Field = keyof typeof HEADERS;
const FIELDS = Object.keys(HEADERS) as Field[];

const NEEDED: readonly Field[] = ['campaign', 'impressions', 'clicks', 'spend', 'orders', 'sales'];
const NEEDED_BY: Readonly<Record<AdsCsvReport, readonly Field[]>> = {
  campaigns: [],
  // Without the match type, two keywords with the same words would become one.
  targets: ['target', 'matchType'],
  search_terms: ['target', 'matchType', 'searchTerm'],
  products: [],
};

/** As the warehouse's columns (AD-5). */
const MAX_LENGTH = {
  campaign: 500,
  adGroup: 500,
  target: 1_000,
  searchTerm: 1_000,
  asin: 200,
  sku: 200,
};
/** One row's amount: £10,000,000.00, as the contract's money fields. */
const MAX_PENCE = 1_000_000_000n;
const WHOLE = /^(?:\d{1,3}(?:,\d{3}){1,2}|\d{1,9})$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `Jan 05, 2026`, `2026-01-05` or `05/01/2026`, which is 5 January. */
function readDay(text: string): string | undefined {
  const m = /^([a-z]{3}) (\d{1,2}), (\d{4})$/i.exec(text);
  if (m === null) return parseDay(text);
  const [, name = '', day = '', year = ''] = m;
  const month = MONTHS.indexOf(name.toLowerCase()) + 1;
  return parseDay(`${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}`);
}

/** `£1,234.56`, `1234.56` or `GBP 1,234.56`; a bare number only when the row says it is pounds. */
function readMoney(text: string, inPounds: boolean): Pence | AdsCsvErrorCode {
  const mark = /^(?:\p{Sc}|[a-z]{3}(?![a-z]))/iu.exec(text)?.[0];
  if (mark !== undefined && !isPounds(mark)) return 'not_gbp';
  const amount = parsePounds(text.slice(mark?.length ?? 0));
  if (amount === undefined || amount > MAX_PENCE) return 'amount_invalid';
  return mark === undefined && !inPounds ? 'currency_missing' : amount;
}
const isPounds = (mark: string) => mark === '£' || mark.toUpperCase() === 'GBP';

/** Which report it is, by what its rows are about. */
function reportOf(has: (field: Field) => boolean): AdsCsvReport | null {
  const product = has('asin') || has('sku');
  const target = has('target') || has('matchType');
  if (has('searchTerm')) return product ? null : 'search_terms';
  if (target) return product ? null : 'targets';
  if (product) return 'products';
  // A report by ad group: perhaps one of the others, with a header that is not known here.
  return has('adGroup') ? null : 'campaigns';
}

type Columns = ReadonlyMap<Field, number>;

function readRow(
  record: CsvRow,
  header: readonly string[],
  columns: Columns,
  report: AdsCsvReport,
  today: string | undefined,
): AdsCsvRow | AdsCsvError[] {
  if (record.cells.length !== header.length) {
    return [{ line: record.line, code: 'row_broken', column: null }];
  }
  const errors: AdsCsvError[] = [];
  const fail = (code: AdsCsvErrorCode, field: Field) => {
    const column = header[columns.get(field) ?? -1] ?? HEADERS[field][0];
    errors.push({ line: record.line, code, column });
  };
  const cell = (field: Field) => (record.cells[columns.get(field) ?? -1] ?? '').trim();
  const required = (field: Field): string => {
    const value = cell(field);
    if (value === '') fail('required', field);
    return value;
  };
  const words = (field: keyof typeof MAX_LENGTH): string | null => {
    const value = NEEDED_BY[report].includes(field) ? required(field) : cell(field);
    if (value.length > MAX_LENGTH[field]) fail('too_long', field);
    return value || null;
  };
  const count = (field: Field): number => {
    const value = required(field);
    if (value !== '' && !WHOLE.test(value)) fail('number_invalid', field);
    return Number(value.replaceAll(',', ''));
  };
  const currency = cell('currency');
  if (columns.has('currency') && currency === '') fail('currency_missing', 'currency');
  else if (currency !== '' && !isPounds(currency)) fail('not_gbp', 'currency');
  const money = (field: Field): Pence => {
    const value = required(field);
    const read = value === '' ? pence(0n) : readMoney(value, columns.has('currency'));
    if (typeof read === 'bigint') return read;
    fail(read, field);
    return pence(0n);
  };

  const date = required('date');
  const day = date === '' ? '' : readDay(date);
  if (day === undefined) fail('date_invalid', 'date');
  else if (today !== undefined && day > today) fail('date_in_future', 'date');
  const campaign = required('campaign');
  if (campaign.length > MAX_LENGTH.campaign) fail('too_long', 'campaign');
  const matchType = cell('matchType').toLowerCase();
  const row: AdsCsvRow = {
    day: day ?? '',
    campaign,
    adGroup: words('adGroup'),
    target: words('target'),
    matchType:
      matchType === 'exact' || matchType === 'phrase' || matchType === 'broad' ? matchType : null,
    searchTerm: words('searchTerm'),
    asin: words('asin'),
    sku: words('sku'),
    impressions: count('impressions'),
    clicks: count('clicks'),
    spend: money('spend'),
    orders: count('orders'),
    units: columns.has('units') ? count('units') : null,
    sales: money('sales'),
  };
  if (report === 'products' && row.asin === null && row.sku === null) {
    fail('required', columns.has('asin') ? 'asin' : 'sku');
  }
  return errors.length > 0 ? errors : row;
}

/** Everything of a row that is not a figure. */
const keyOf = (r: AdsCsvRow) =>
  JSON.stringify([
    r.day,
    r.campaign,
    r.adGroup,
    r.target,
    r.matchType,
    r.searchTerm,
    r.asin,
    r.sku,
  ]);

function add(to: AdsCsvRow, more: AdsCsvRow): void {
  to.impressions += more.impressions;
  to.clicks += more.clicks;
  to.spend = pence(to.spend + more.spend);
  to.orders += more.orders;
  to.units = to.units === null || more.units === null ? null : to.units + more.units;
  to.sales = pence(to.sales + more.sales);
}

/**
 * Reads one report. The rows may be stored only when `errors` is empty. `today` is the London day; no
 * row is later than it.
 */
export function readAdsCsv(text: string, options: { today?: string } = {}): AdsCsvReading {
  const refused = (
    report: AdsCsvReport | null,
    lines: number,
    ...errors: readonly Omit<AdsCsvError, 'line'>[]
  ): AdsCsvReading => ({
    report,
    lines,
    valid: 0,
    rows: [],
    errors: errors.map((e) => ({ line: 1, ...e })),
  });

  let parsed;
  try {
    parsed = parseCsv(text);
  } catch {
    return refused(null, 0, { code: 'csv_invalid', column: null });
  }
  // PostgreSQL cannot store it, and no report has it: a file in another encoding does.
  if (text.includes('\u0000')) return refused(null, 0, { code: 'csv_invalid', column: null });
  const header = parsed.header.map((name) => name.replace(/\s+/g, ' '));
  const records = parsed.rows.filter((r) => r.cells.some((c) => c.trim() !== ''));

  const columns = new Map<Field, number>();
  const repeated: string[] = [];
  header.forEach((name, at) => {
    const field = FIELDS.find((f) => (HEADERS[f] as readonly string[]).includes(name));
    if (field === undefined) return;
    if (columns.has(field)) repeated.push(name);
    else columns.set(field, at);
  });
  const report = reportOf((field) => columns.has(field));
  const missing = [...NEEDED, ...(report === null ? [] : NEEDED_BY[report])].filter(
    (field) => !columns.has(field),
  );
  const problems: Omit<AdsCsvError, 'line'>[] = [
    ...repeated.map((column) => ({ code: 'column_repeated' as const, column })),
    ...missing.map((field) => ({ code: 'column_missing' as const, column: HEADERS[field][0] })),
  ];
  if (!columns.has('date')) problems.push({ code: 'not_daily', column: HEADERS.date[0] });
  if (problems.length > 0) return refused(report, records.length, ...problems);
  if (report === null) {
    return refused(null, records.length, { code: 'report_unknown', column: null });
  }
  if (records.length === 0) return refused(report, 0, { code: 'rows_missing', column: null });

  const rows = new Map<string, AdsCsvRow>();
  const errors: AdsCsvError[] = [];
  let valid = 0;
  for (const record of records) {
    const read = readRow(record, header, columns, report, options.today);
    if (Array.isArray(read)) {
      errors.push(...read.slice(0, ADS_CSV_ERRORS_MAX - errors.length));
      continue;
    }
    valid += 1;
    const key = keyOf(read);
    const same = rows.get(key);
    if (same === undefined) rows.set(key, read);
    else add(same, read);
  }
  return { report, lines: records.length, valid, rows: [...rows.values()], errors };
}
