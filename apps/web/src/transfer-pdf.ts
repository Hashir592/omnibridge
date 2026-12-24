import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from '@cantoo/pdf-lib';
import { formatLondonDate, type TransferVat } from '@omnibridge/core';
import type { Company, TransferRecord, TransferType } from '@omnibridge/db';
import { printable } from './packing-slip.ts';

/*
 * ICT-3: the "Intercompany transfer record". One is drawn for each version of a posted transfer and
 * kept with that version, so an old one can always be read again as it was.
 */

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 48;
const RIGHT = A4[0] - MARGIN;

export const TYPE_LABEL: Record<TransferType, string> = {
  fulfilment_service: 'Fulfilment service',
  overhead_recharge: 'Overhead recharge',
  stock_recharge: 'Stock recharge',
  other: 'Other',
};

export const VAT_LABEL: Record<TransferVat, string> = {
  standard: 'Standard rate 20%',
  zero: 'Zero rate 0%',
  internal: 'Internal, no VAT effect',
};

/** Pence as pounds: "£1,234.50". */
export function pounds(value: bigint): string {
  const digits = (value < 0n ? -value : value).toString().padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ',');
  return `${value < 0n ? '-' : ''}£${whole}.${digits.slice(-2)}`;
}

/** YYYY-MM-DD as DD/MM/YYYY. */
export const day = (d: string) => d.split('-').reverse().join('/');

/** Whole words per line; a word that is too long on its own is cut into pieces. */
function wrap(font: PDFFont, text: string, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of printable(font, text.replace(/\s+/g, ' ').trim()).split(' ')) {
    const longer = line === '' ? word : `${line} ${word}`;
    if (font.widthOfTextAtSize(longer, size) <= width) {
      line = longer;
      continue;
    }
    if (line !== '') lines.push(line);
    line = '';
    for (const ch of word) {
      if (font.widthOfTextAtSize(line + ch, size) > width) {
        lines.push(line);
        line = '';
      }
      line += ch;
    }
  }
  lines.push(line);
  return lines;
}

function companyLines(c: Company): string[] {
  const a = c.registeredAddress;
  return [
    c.legalName,
    ...[a.line1, a.line2, a.city, a.postcode, a.country].flatMap((l) =>
      l === undefined || l === '' ? [] : [l],
    ),
    ...(c.companyNumber === null ? [] : [`Company number ${c.companyNumber}`]),
    ...(c.vatNumber === null ? [] : [`VAT number ${c.vatNumber}`]),
  ];
}

export async function renderTransferRecord(t: TransferRecord): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Intercompany transfer record ${t.reference}`);
  doc.setCreationDate(t.madeAt);
  doc.setModificationDate(t.madeAt);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;

  /** Starts a new page when the next `height` points do not fit. */
  const room = (height: number) => {
    if (y - height >= MARGIN) return;
    page = doc.addPage(A4);
    y = A4[1] - MARGIN;
  };
  const at = (text: string, x: number, size = 10, font = regular) => {
    page.drawText(printable(font, text), { x, y, size, font });
  };
  const right = (text: string, size = 10, font = regular) => {
    const shown = printable(font, text);
    page.drawText(shown, { x: RIGHT - font.widthOfTextAtSize(shown, size), y, size, font });
  };
  const rule = () => {
    page.drawLine({
      start: { x: MARGIN, y: y + 6 },
      end: { x: RIGHT, y: y + 6 },
      thickness: 0.5,
    });
    y -= 8;
  };

  at('Intercompany transfer record', MARGIN, 18, bold);
  y -= 26;
  at(`${t.reference}, version ${String(t.version)}`, MARGIN, 12, bold);
  y -= 18;
  at(`Transfer date ${day(t.date)}`, MARGIN);
  y -= 14;
  at(`Type: ${TYPE_LABEL[t.type]}`, MARGIN);
  y -= 26;

  const middle = MARGIN + (RIGHT - MARGIN) / 2;
  const half = middle - MARGIN - 16;
  const from = companyLines(t.from).flatMap((l) => wrap(regular, l, 10, half));
  const to = companyLines(t.to).flatMap((l) => wrap(regular, l, 10, half));
  at('From', MARGIN, 10, bold);
  at('To', middle, 10, bold);
  y -= 14;
  for (let i = 0; i < Math.max(from.length, to.length); i += 1) {
    at(from[i] ?? '', MARGIN);
    at(to[i] ?? '', middle);
    y -= 13;
  }
  y -= 14;

  for (const line of wrap(regular, t.description, 10, RIGHT - MARGIN)) {
    room(14);
    at(line, MARGIN);
    y -= 13;
  }
  y -= 14;

  const vatAt = RIGHT - 210;
  room(40);
  at('Description', MARGIN, 10, bold);
  at('VAT', vatAt, 10, bold);
  right('Net', 10, bold);
  y -= 14;
  rule();
  for (const l of t.lines) {
    const text = wrap(regular, l.description, 10, vatAt - MARGIN - 12);
    room(Math.min(text.length, 40) * 13);
    text.forEach((part, i) => {
      room(13);
      at(part, MARGIN);
      if (i === 0) {
        at(VAT_LABEL[l.vat], vatAt);
        right(pounds(l.net));
      }
      y -= 13;
    });
    y -= 3;
  }
  room(30 + (t.groups.length + 3) * 15);
  rule();
  for (const g of t.groups) {
    at(`${VAT_LABEL[g.treatment]} on ${pounds(g.net)}`, MARGIN);
    right(pounds(g.vat));
    y -= 15;
  }
  y -= 6;
  for (const [label, value, font] of [
    ['Net', t.net, regular],
    ['VAT', t.vat, regular],
    ['Total', t.gross, bold],
  ] as const) {
    at(label, vatAt, 10, font);
    right(pounds(value), 10, font);
    y -= 15;
  }
  room(24);
  y -= 10;
  at(`Made by OmniBridge on ${formatLondonDate(t.madeAt)}`, MARGIN, 8);
  return doc.save();
}
