import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openListingsReport } from './listings-report.ts';

const HEAD =
  'item-name\titem-description\tlisting-id\tseller-sku\tquantity\tasin1\tfulfillment-channel';
const row = (sku: string, qty: string, channel: string, name = `Item ${sku}`) =>
  `${name}\tfree "text"\tL-${sku}\t${sku}\t${qty}\tB0${sku}\t${channel}`;
const answer = (body: Uint8Array, type = 'text/plain; charset=UTF-8') =>
  new Response(Buffer.from(body), { headers: { 'content-type': type } });
const all = async (res: Response, gzip: boolean, skip = 0) => {
  const report = openListingsReport(res, { gzip, skip });
  const out = [];
  for (;;) {
    const part = await report.read(2);
    out.push(...part.items);
    if (part.done) return out;
  }
};

describe('GET_MERCHANT_LISTINGS_ALL_DATA (CAT-5, T-1801)', () => {
  it('[CAT-5][INV-9] reads SKU, ASIN, title, quantity and who fulfils it, a few rows at a time', async () => {
    const text = [
      HEAD,
      row('A', '5', 'DEFAULT'),
      row('B', '', 'AMAZON_EU'),
      row('C', '0', ''),
    ].join('\r\n');
    expect(await all(answer(gzipSync(text)), true)).toEqual([
      {
        externalSku: 'A',
        externalId: 'B0A',
        title: 'Item A',
        fulfilment: 'mfn',
        inventoryApi: null,
        quantity: 5,
      },
      {
        externalSku: 'B',
        externalId: 'B0B',
        title: 'Item B',
        fulfilment: 'fba',
        inventoryApi: null,
        quantity: null,
      },
      {
        externalSku: 'C',
        externalId: 'B0C',
        title: 'Item C',
        fulfilment: null,
        inventoryApi: null,
        quantity: 0,
      },
    ]);
  });

  it('[CAT-5] goes on from a row, reads the charset Amazon names, and leaves out a row with no SKU', async () => {
    const text = [HEAD, row('A', '1', 'DEFAULT'), row('', '1', 'DEFAULT')].join('\n');
    const last = `\n${row('É1', '2', 'DEFAULT', 'Caf\u00e9')}\n`;
    const latin = Buffer.from(text + last, 'latin1');
    const type = 'text/plain;charset=Cp1252';
    expect((await all(answer(latin, type), false)).map((l) => l.title)).toEqual(['Item A', 'Café']);
    expect((await all(answer(latin, type), false, 1)).map((l) => l.externalSku)).toEqual(['É1']);
  });

  it('[INT-5] a report without its SKU column fails its parser, naming the column only', async () => {
    const read = all(answer(Buffer.from('item-name\tquantity\nSecret thing\t1\n')), false);
    await expect(read).rejects.toMatchObject({
      name: 'ProviderParserError',
      parser: 'listings_report',
      path: 'seller-sku',
    });
  });

  it('[CAT-5] a download that breaks off is an outage to try again, never a short list', async () => {
    const cut = gzipSync([HEAD, row('A', '1', 'DEFAULT')].join('\n')).subarray(0, 40);
    await expect(all(answer(cut), true)).rejects.toMatchObject({ name: 'ProviderUnavailable' });
  });
});
