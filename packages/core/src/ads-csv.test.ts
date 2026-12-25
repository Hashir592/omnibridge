import { describe, expect, it } from 'vitest';
import { ADS_CSV_ERRORS_MAX, readAdsCsv } from './ads-csv.ts';

/** Header names as we expect the console to write them, a trailing space included. */
const TERMS =
  'Date,Portfolio name,Currency,Campaign Name,Ad Group Name,Targeting,Match Type,Customer Search Term,Impressions,Clicks,Click-Thru Rate (CTR),Cost Per Click (CPC),Spend,7 Day Total Sales ,Total Advertising Cost of Sales (ACOS) ,7 Day Total Orders (#),7 Day Total Units (#)';
const TERM_ROW =
  '"Jan 05, 2026",No Portfolio,GBP,Hoses,Main,garden hose,EXACT,garden hose 30m,120,3,2.5%,£0.35,£1.05,"£1,234.56",0.1%,2,3';

const CAMPAIGNS = 'Date,Currency,Campaign Name,Impressions,Clicks,Spend,Orders,Sales,Units'
  .replace('Orders', '7 Day Total Orders (#)')
  .replace('Sales', '7 Day Total Sales')
  .replace('Units', '7 Day Total Units (#)');
const file = (...rows: string[]) => [CAMPAIGNS, ...rows].join('\n');
const campaign = (
  over: Partial<Record<'day' | 'currency' | 'name' | 'clicks' | 'spend', string>>,
) =>
  [
    over.day ?? '2026-01-05',
    over.currency ?? 'GBP',
    over.name ?? 'Hoses',
    '100',
    over.clicks ?? '4',
    over.spend ?? '1.20',
    '1',
    '9.99',
    '1',
  ].join(',');
const errorsOf = (text: string) =>
  readAdsCsv(text).errors.map((e) => `${String(e.line)} ${e.code} ${e.column ?? '-'}`);

describe('a console report as CSV (ADS-5)', () => {
  it('[ADS-5] reads a search term report, with BOM, CRLF and money without floats', () => {
    expect(readAdsCsv(`﻿${TERMS}\r\n${TERM_ROW}\r\n`)).toEqual({
      report: 'search_terms',
      lines: 1,
      valid: 1,
      errors: [],
      rows: [
        {
          day: '2026-01-05',
          campaign: 'Hoses',
          adGroup: 'Main',
          target: 'garden hose',
          matchType: 'exact',
          searchTerm: 'garden hose 30m',
          asin: null,
          sku: null,
          impressions: 120,
          clicks: 3,
          spend: 105n,
          orders: 2,
          units: 3,
          sales: 123_456n,
        },
      ],
    });
  });

  it('[ADS-5] tells the four reports apart by their columns', () => {
    const figures = 'Impressions,Clicks,Spend,14 Day Total Orders (#),14 Day Total Sales';
    const kind = (names: string, cells: string) => {
      const read = readAdsCsv(
        `Date,Currency,Campaign Name,${names}${figures}\n2026-01-05,GBP,C,${cells}1,1,1,1,1`,
      );
      expect(read.errors).toEqual([]);
      return read.report;
    };
    expect(kind('', '')).toBe('campaigns');
    expect(kind('Ad Group Name,Targeting,Match Type,', 'A,hose,BROAD,')).toBe('targets');
    expect(kind('Targeting,Match Type,Customer Search Term,', 'hose,BROAD,x,')).toBe(
      'search_terms',
    );
    expect(kind('Advertised SKU,Advertised ASIN,', 'HOSE-30M,B0EXAMPLE1,')).toBe('products');
    expect(kind('Advertised ASIN,', 'B0EXAMPLE1,')).toBe('products');
  });

  it('[ADS-5] refuses a report that is none of the four instead of guessing', () => {
    const head = 'Date,Currency,Campaign Name,Impressions,Clicks,Spend,7 Day Total Orders (#)';
    for (const extra of [
      'Ad Group Name',
      'Targeting,Match Type,Advertised ASIN',
      'Customer Search Term,Advertised SKU',
    ]) {
      const read = readAdsCsv(`${head},7 Day Total Sales,${extra}\n`);
      expect(read.report).toBeNull();
      expect(read.errors).toEqual([{ line: 1, code: 'report_unknown', column: null }]);
    }
  });

  it('[ADS-5] header names match in any case and order, other columns are left alone', () => {
    const text = [
      ' SPEND ,campaign  name,DATE,currency,clicks,impressions,14 day total sales,14 Day Total Orders (#),Last Year Spend',
      '1.2,Hoses,05/01/2026,gbp,4,"1,100",0,0,77',
    ].join('\n');
    const read = readAdsCsv(text);
    expect(read.errors).toEqual([]);
    expect(read.rows).toMatchObject([
      { day: '2026-01-05', campaign: 'Hoses', impressions: 1_100, spend: 120n, sales: 0n },
    ]);
  });

  it('[ADS-5] units are unknown, not 0, when the report has no column for them', () => {
    const head = CAMPAIGNS.slice(0, CAMPAIGNS.lastIndexOf(','));
    expect(readAdsCsv(`${head}\n2026-01-05,GBP,Hoses,1,1,1,1,1`).rows[0]?.units).toBeNull();
  });

  it('[ADS-5] reads the three date forms, UK order, and no other', () => {
    for (const day of ['"Jan 05, 2026"', '"jan 5, 2026"', '2026-01-05', '05/01/2026']) {
      expect(readAdsCsv(file(campaign({ day }))).rows[0]?.day).toBe('2026-01-05');
    }
    for (const day of [
      '01/25/2026',
      '"Feb 30, 2026"',
      '5 Jan',
      '2026-01',
      '46027',
      '"Foo 05, 2026"',
    ]) {
      expect(errorsOf(file(campaign({ day })))).toEqual(['2 date_invalid date']);
    }
  });

  it('[ADS-5] refuses a day after today, when it is told which day that is', () => {
    const text = file(
      campaign({ day: '2026-01-04' }),
      campaign({ day: '05/01/2026' }),
      campaign({ day: '"Jan 06, 2026"' }),
      campaign({ day: '2027-01-01' }),
    );
    const read = readAdsCsv(text, { today: '2026-01-05' });
    expect(read).toMatchObject({ lines: 4, valid: 2 });
    expect(read.errors).toEqual([
      { line: 4, code: 'date_in_future', column: 'date' },
      { line: 5, code: 'date_in_future', column: 'date' },
    ]);
    expect(read.rows.map((r) => r.day)).toEqual(['2026-01-04', '2026-01-05']);
    // Without it, no day is too late.
    expect(readAdsCsv(text)).toMatchObject({ valid: 4, errors: [] });
  });

  it('[ADS-5] refuses a report over a period: it has no daily Date column', () => {
    const text = file(campaign({})).replace('Date', 'Start Date,End Date');
    expect(errorsOf(text)).toEqual(['1 not_daily date']);
  });

  it('[ADS-5] reads pounds in the ways the console and a spreadsheet write them', () => {
    const money = (spend: string) => readAdsCsv(file(campaign({ spend })));
    for (const spend of ['"£1,234.56"', '1234.56', '"GBP 1,234.56"', '"1,234.56"', '£1234.56']) {
      expect(money(spend).rows[0]?.spend).toBe(123_456n);
    }
    expect(money('0.29').rows[0]?.spend).toBe(29n);
    for (const spend of ['-1.00', '1.234', '1e3', 'n/a', '"1,2"', '10000000.01', '=1+1']) {
      expect(money(spend).errors).toEqual([{ line: 2, code: 'amount_invalid', column: 'spend' }]);
    }
  });

  it('[ADS-5] refuses any currency but pounds, in the column or in the amount', () => {
    expect(errorsOf(file(campaign({ currency: 'EUR' })))).toEqual(['2 not_gbp currency']);
    expect(errorsOf(file(campaign({ currency: '' })))).toEqual(['2 currency_missing currency']);
    for (const spend of ['€1.20', '$1.20', 'EUR 1.20']) {
      expect(errorsOf(file(campaign({ spend })))).toEqual(['2 not_gbp spend']);
    }
  });

  it('[ADS-5] without a Currency column every amount must say that it is pounds', () => {
    const head =
      'Date,Campaign Name,Impressions,Clicks,Spend,7 Day Total Orders (#),7 Day Total Sales';
    expect(readAdsCsv(`${head}\n2026-01-05,Hoses,1,1,£1.20,1,GBP 9.99`).rows).toMatchObject([
      { spend: 120n, sales: 999n },
    ]);
    expect(errorsOf(`${head}\n2026-01-05,Hoses,1,1,£1.20,1,9.99`)).toEqual([
      '2 currency_missing 7 day total sales',
    ]);
  });

  it('[ADS-5] an empty figure is refused: it does not mean 0', () => {
    expect(errorsOf(file(campaign({ clicks: '', spend: '' })))).toEqual([
      '2 required clicks',
      '2 required spend',
    ]);
    for (const clicks of ['1.5', '-1', 'x', '9999999999']) {
      expect(errorsOf(file(campaign({ clicks })))).toEqual(['2 number_invalid clicks']);
    }
  });

  it('[ADS-5] duplicate rows add up, days and names stay apart', () => {
    const read = readAdsCsv(
      file(
        campaign({ spend: '0.10' }),
        campaign({ spend: '0.20' }),
        campaign({ day: '2026-01-06' }),
        campaign({ name: 'hoses' }),
      ),
    );
    expect(read).toMatchObject({ lines: 4, valid: 4, errors: [] });
    expect(read.rows.map((r) => [r.day, r.campaign, r.clicks, r.spend, r.sales, r.units])).toEqual([
      ['2026-01-05', 'Hoses', 8, 30n, 1_998n, 2],
      ['2026-01-06', 'Hoses', 4, 120n, 999n, 1],
      ['2026-01-05', 'hoses', 4, 120n, 999n, 1],
    ]);
  });

  it('[ADS-5] a formula and a line break in a name are just text', () => {
    const read = readAdsCsv(
      file(campaign({ name: '"=HYPERLINK(""x"")\nB"' }), campaign({ clicks: 'x' })),
    );
    expect(read.rows[0]?.campaign).toBe('=HYPERLINK("x")\nB');
    expect(read.errors).toEqual([{ line: 4, code: 'number_invalid', column: 'clicks' }]);
  });

  it('[ADS-5] a match type is one of three, a dash is none', () => {
    const type = (cell: string) =>
      readAdsCsv(`${TERMS}\n${TERM_ROW.replace('EXACT', cell)}`).rows[0]?.matchType;
    expect([type('Broad'), type('phrase'), type('-'), type('')]).toEqual([
      'broad',
      'phrase',
      null,
      null,
    ]);
  });

  it('[ADS-5] a row must say what it is about', () => {
    expect(errorsOf(file(campaign({ name: ' ' })))).toEqual(['2 required campaign name']);
    expect(errorsOf(file(campaign({ name: 'x'.repeat(501) })))).toEqual([
      '2 too_long campaign name',
    ]);
    expect(errorsOf(`${TERMS}\n${TERM_ROW.replace('garden hose 30m', '')}`)).toEqual([
      '2 required customer search term',
    ]);
    const products = file(campaign({})).replace('Clicks', 'Clicks,Advertised ASIN,Advertised SKU');
    expect(errorsOf(products.replace(',4,', ',4,,,'))).toEqual(['2 required advertised asin']);
    expect(readAdsCsv(products.replace(',4,', ',4,,SKU-1,')).rows).toMatchObject([
      { asin: null, sku: 'SKU-1' },
    ]);
  });

  it('[ADS-5] a row with too many or too few cells is refused, an empty one is skipped', () => {
    const [blank, long, short] = [',,,,,,,,', `${campaign({})},1`, '2026-01-05,GBP'];
    expect(errorsOf(file(blank, long, short))).toEqual(['3 row_broken -', '4 row_broken -']);
    // An amount with its comma but no quotes.
    expect(errorsOf(file(campaign({ spend: '£1,234.56' })))).toEqual(['2 row_broken -']);
  });

  it('[ADS-5] names every missing column, and one that is there twice', () => {
    expect(errorsOf('Date,Campaign Name\n2026-01-05,Hoses')).toEqual([
      '1 column_missing impressions',
      '1 column_missing clicks',
      '1 column_missing spend',
      '1 column_missing 7 day total orders (#)',
      '1 column_missing 7 day total sales',
    ]);
    expect(errorsOf(`${CAMPAIGNS},14 Day Total Sales\n`)).toEqual([
      '1 column_repeated 14 day total sales',
    ]);
  });

  it('[ADS-5] refuses a file that is no CSV, or holds no rows', () => {
    expect(errorsOf(`${CAMPAIGNS}\n"open`)).toEqual(['1 csv_invalid -']);
    expect(errorsOf(file(campaign({ name: 'a\u0000b' })))).toEqual(['1 csv_invalid -']);
    expect(errorsOf(CAMPAIGNS)).toEqual(['1 rows_missing -']);
  });

  it('[ADS-5] counts every bad line but lists only the first errors', () => {
    const bad = Array.from({ length: ADS_CSV_ERRORS_MAX + 10 }, () => campaign({ clicks: 'x' }));
    const read = readAdsCsv(file(campaign({}), ...bad));
    expect(read).toMatchObject({ lines: bad.length + 1, valid: 1 });
    expect(read.errors).toHaveLength(ADS_CSV_ERRORS_MAX);
  });
});
