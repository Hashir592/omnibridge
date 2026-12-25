/*
 * ADS-4: one part of a finished daily report, from its download link to rows. A file that cannot
 * be read whole is refused: a missing value does not mean zero, and a day stored with a hole in it
 * would look like a day with less spend.
 */
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import {
  defineParser,
  freeText,
  ProviderParserError,
  ProviderRejected,
  ProviderUnavailable,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { FIELD, GBP, MATCH_TYPES } from './names.ts';
import { ADS_TOO_LARGE } from './reports.ts';
import type { AdsDataset, AdsReportRow } from './types.ts';
import { AmazonId, Pence, quoteIds } from './values.ts';

const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Unpacked. The worker's memory is small: a larger file is asked for again in fewer days. */
const MAX_BYTES = 60_000_000;

const Whole = z.number().int().nonnegative();
/** Null is Amazon's "none" (Sponsored Brands has no SKU); a key left out is a broken file. */
const Id = AmazonId.nullable();
const Words = freeText(1000).nullable();

const common = {
  [FIELD.day]: z.iso.date(),
  [FIELD.campaignId]: AmazonId,
  [FIELD.impressions]: Whole,
  [FIELD.clicks]: Whole,
  [FIELD.spend]: Pence,
  [FIELD.orders]: Whole,
  [FIELD.sales]: Pence,
  [FIELD.units]: Whole,
};
const target = {
  [FIELD.adGroupId]: Id,
  [FIELD.targetId]: Id,
  [FIELD.targetText]: Words,
  [FIELD.matchType]: Words,
};

const CurrencyV1 = defineParser(
  'amazon_ads',
  'report_currency',
  1,
  z.object({ [FIELD.currency]: z.string().min(1) }),
);
const ROWS = {
  campaigns: defineParser('amazon_ads', 'report_campaigns', 1, z.object(common)),
  targets: defineParser('amazon_ads', 'report_targets', 1, z.object({ ...common, ...target })),
  search_terms: defineParser(
    'amazon_ads',
    'report_search_terms',
    1,
    z.object({ ...common, ...target, [FIELD.searchTerm]: Words }),
  ),
  products: defineParser(
    'amazon_ads',
    'report_products',
    1,
    z.object({
      ...common,
      [FIELD.adGroupId]: Id,
      [FIELD.asin]: Id,
      [FIELD.sellerSku]: Words,
    }),
  ),
} as const;

type CommonRow = ReturnType<typeof ROWS.campaigns.parse>;
type AnyRow = CommonRow &
  Partial<ReturnType<typeof ROWS.search_terms.parse> & ReturnType<typeof ROWS.products.parse>>;

function rowOf(dataset: AdsDataset, raw: unknown): AdsReportRow {
  const r: AnyRow = ROWS[dataset].parse(raw);
  return {
    day: r[FIELD.day],
    campaignId: r[FIELD.campaignId],
    adGroupId: r[FIELD.adGroupId] ?? null,
    targetId: r[FIELD.targetId] ?? null,
    targetText: r[FIELD.targetText] ?? null,
    matchType: MATCH_TYPES.get(r[FIELD.matchType] ?? '') ?? null,
    searchTerm: r[FIELD.searchTerm] ?? null,
    asin: r[FIELD.asin] ?? null,
    sellerSku: r[FIELD.sellerSku] ?? null,
    impressions: r[FIELD.impressions],
    clicks: r[FIELD.clicks],
    spendPence: r[FIELD.spend],
    orders: r[FIELD.orders],
    units: r[FIELD.units],
    salesPence: r[FIELD.sales],
  };
}

const unreadable = (dataset: AdsDataset, path: string) =>
  new ProviderParserError('amazon_ads', ROWS[dataset].name, ROWS[dataset].version, path);
const tooLarge = () => new ProviderRejected('amazon_ads', ADS_TOO_LARGE);

/** The download, whole. A connection that breaks half way is worth another try. */
async function bytesOf(res: Response, max: number): Promise<Buffer> {
  if (res.body === null) return Buffer.alloc(0);
  const body: ReadableStream<Uint8Array> = res.body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await reader.read();
    } catch {
      throw new ProviderUnavailable('amazon_ads');
    }
    if (next.done) return Buffer.concat(chunks);
    chunks.push(next.value);
    size += next.value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
  }
}

const unzip = promisify<Buffer, { maxOutputLength: number }, Buffer>(gunzip);

/** The file as text. It is unpacked only if it still is packed: the HTTP client may have done it. */
export async function reportPartText(
  res: Response,
  dataset: AdsDataset,
  max = MAX_BYTES,
): Promise<string> {
  let bytes = await bytesOf(res, max);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = await unzip(bytes, { maxOutputLength: max });
    } catch (err) {
      if (err instanceof RangeError) throw tooLarge();
      throw unreadable(dataset, '(gzip)');
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw unreadable(dataset, '(text)');
  }
}

/** Amazon does not say which: one JSON array, one object per line, or nothing for no rows. */
function* recordsOf(text: string, dataset: AdsDataset): Generator {
  const read = (json: string): unknown => {
    try {
      return JSON.parse(quoteIds(json));
    } catch {
      // A SyntaxError quotes the file, so it is dropped.
      throw unreadable(dataset, '(json)');
    }
  };
  const start = /\S/.exec(text)?.[0];
  if (start === undefined) return;
  if (start === '[') {
    const all = read(text);
    if (Array.isArray(all)) yield* all as unknown[];
  } else if (start === '{') {
    for (const line of text.split('\n')) if (line.trim() !== '') yield read(line);
  } else {
    throw unreadable(dataset, '(json)');
  }
}

export async function readPart(
  http: ProviderHttp,
  url: string,
  dataset: AdsDataset,
): Promise<{ readonly rows: readonly AdsReportRow[]; readonly otherCurrency: number }> {
  // The link carries its own signature: our token and client ID must not go to that host.
  const res = await http.request('amazon_ads', { url, timeoutMs: DOWNLOAD_TIMEOUT_MS });
  if (!res.ok) {
    await res.body?.cancel();
    // The store answers 403 for a link that has ended: ask for the report's state again and use
    // the new link. As AuthFailed it would count against the seller's sign-in.
    throw new ProviderUnavailable('amazon_ads', res.status);
  }
  const rows: AdsReportRow[] = [];
  let otherCurrency = 0;
  for (const record of recordsOf(await reportPartText(res, dataset), dataset)) {
    // One advertiser account covers every country it sells in (TEN-6: pounds only).
    if (CurrencyV1.parse(record)[FIELD.currency] === GBP) rows.push(rowOf(dataset, record));
    else otherCurrency += 1;
  }
  return { rows, otherCurrency };
}
