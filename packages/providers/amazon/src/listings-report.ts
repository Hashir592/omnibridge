import {
  ProviderParserError,
  ProviderUnavailable,
  type ListingInfo,
} from '@omnibridge/provider-kit';

/*
 * The report GET_MERCHANT_LISTINGS_ALL_DATA (CAT-5): every listing of the seller as tab-separated
 * text, one header row, no quoting. It can be large (it holds the descriptions), so it is read as a
 * stream, a few hundred rows at a time, and never held whole.
 */

const PARSER = { name: 'listings_report', version: 1 } as const;
/** Far longer than any row: a file that never ends a line is not this report. */
const MAX_ROW = 1_000_000;

export interface ListingsReport {
  /** The next rows, at most `max` of them; `done` once the last row was read. */
  read(max: number): Promise<{ items: ListingInfo[]; rows: number; done: boolean }>;
  /** Stops the download of a report that is not read to its end. */
  close(): Promise<void>;
}

/** The charset Amazon names in the answer (Cp1252 for some marketplaces); UTF-8 when it names none. */
function decoderFor(res: Response): TextDecoderStream {
  const charset = /charset="?([^\s;"]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoderStream(charset ?? 'utf-8');
  } catch {
    return new TextDecoderStream('utf-8');
  }
}

/** Opens a downloaded report document after `skip` rows, which an earlier run already stored. */
export function openListingsReport(
  res: Response,
  options: { gzip: boolean; skip?: number },
): ListingsReport {
  if (res.body === null) throw new ProviderUnavailable('amazon', res.status);
  const bytes = options.gzip ? res.body.pipeThrough(new DecompressionStream('gzip')) : res.body;
  const reader = bytes.pipeThrough(decoderFor(res)).getReader();
  let columns: Map<string, number> | undefined;
  let left = options.skip ?? 0;
  let rest = '';
  let ended = false;

  /** The next line, or undefined after the last. */
  async function line(): Promise<string | undefined> {
    for (;;) {
      const at = rest.indexOf('\n');
      if (at >= 0) {
        const out = rest.slice(0, at);
        rest = rest.slice(at + 1);
        return out.replace(/\r$/, '');
      }
      if (ended) {
        const out = rest.replace(/\r$/, '');
        rest = '';
        return out === '' ? undefined : out;
      }
      if (rest.length > MAX_ROW) {
        throw new ProviderParserError('amazon', PARSER.name, PARSER.version, '(row)');
      }
      try {
        const { value, done } = await reader.read();
        if (done) ended = true;
        else rest += value;
      } catch {
        // A broken connection or a cut-off file: the next run goes on from the last stored row.
        throw new ProviderUnavailable('amazon');
      }
    }
  }

  async function header(): Promise<Map<string, number>> {
    const names = ((await line()) ?? '').replace(/^\uFEFF/, '').split('\t');
    const found = new Map(names.map((name, i) => [name.trim().toLowerCase(), i] as const));
    for (const needed of ['seller-sku', 'fulfillment-channel']) {
      if (!found.has(needed)) {
        throw new ProviderParserError('amazon', PARSER.name, PARSER.version, needed);
      }
    }
    return found;
  }

  return {
    async read(max) {
      columns ??= await header();
      const at = columns;
      const items: ListingInfo[] = [];
      let rows = 0;
      while (rows < max) {
        const text = await line();
        if (text === undefined) return { items, rows, done: true };
        if (left > 0) {
          left -= 1;
          continue;
        }
        rows += 1;
        const cells = text.split('\t');
        const cell = (name: string) =>
          (cells[at.get(name) ?? -1] ?? '').replaceAll('\u0000', '').trim();
        const sku = cell('seller-sku');
        // Nothing to find a listing by: not a listing we can show or write to.
        if (sku === '') continue;
        items.push(listing(sku, cell));
      }
      return { items, rows, done: false };
    },
    async close() {
      await reader.cancel().catch(() => undefined);
    },
  };
}

function listing(sku: string, cell: (name: string) => string): ListingInfo {
  const channel = cell('fulfillment-channel');
  const quantity = cell('quantity');
  return {
    externalSku: sku,
    externalId: cell('asin1') || cell('product-id') || cell('listing-id') || sku,
    title: cell('item-name').slice(0, 500) || null,
    // DEFAULT is merchant-fulfilled; any other code (AMAZON_EU, ...) is FBA (INV-9).
    fulfilment: channel === '' ? null : channel === 'DEFAULT' ? 'mfn' : 'fba',
    inventoryApi: null,
    // FBA rows leave it blank: Amazon holds that stock.
    quantity: /^\d{1,9}$/.test(quantity) ? Number(quantity) : null,
  };
}
