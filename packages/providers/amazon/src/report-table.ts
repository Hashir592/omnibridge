import { ProviderParserError } from '@omnibridge/provider-kit';

/** Amazon's order number, as its seller reports print it. */
export const ORDER_ID = /^[A-Z0-9]{3}-\d{7}-\d{7}$/;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A day as Amazon's flat files write it: `20/12/26`, `20/12/2026` (day first in the UK),
 * `20-Dec-2026` or `2026-12-20`, with or without a time. Undefined for a day that does not exist.
 */
export function reportDay(text: string): string | undefined {
  const two = (n: string | number) => String(n).padStart(2, '0');
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  const named = /^(\d{1,2})-([a-z]{3})-(\d{4})$/i.exec(text);
  let iso = text.replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, '$1');
  if (uk) iso = `${(uk[3] ?? '').padStart(4, '20')}-${two(uk[2] ?? '')}-${two(uk[1] ?? '')}`;
  if (named) {
    const month = MONTHS.indexOf((named[2] ?? '').toLowerCase()) + 1;
    iso = `${named[3] ?? ''}-${two(month)}-${two(named[1] ?? '')}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const at = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(iso) ? iso : undefined;
}

/**
 * A tab-separated report with one header row, read by column name: a column that is not there
 * fails the parser (HLT-4), and one that is not named here is never read.
 */
export function readTable<C extends string>(
  parser: { name: string; version: number },
  columns: readonly C[],
  text: string,
): { rows: ((column: C) => string)[]; fail: (path: string) => ProviderParserError } {
  const fail = (path: string) =>
    new ProviderParserError('amazon', parser.name, parser.version, path);
  const [header = '', ...lines] = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const names = header.split('\t').map((name) => name.trim().toLowerCase());
  const at = new Map(names.map((name, i) => [name, i] as const));
  for (const column of columns) if (!at.has(column)) throw fail(column);
  const rows = lines
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const cells = line.split('\t');
      return (column: C) => (cells[at.get(column) ?? -1] ?? '').replaceAll('\u0000', '').trim();
    });
  return { rows, fail };
}
