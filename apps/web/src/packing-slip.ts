import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from '@cantoo/pdf-lib';
import { formatLondonDate } from '@omnibridge/core';

/** One slip: the order, its items and where it goes. Never stored (SHP-6). */
export interface Slip {
  orderRef: string;
  placedAt: Date;
  /** The delivery block from a logged full read; null when the buyer's record is gone. */
  deliverTo: readonly string[] | null;
  lines: readonly { sku: string; title: string; quantity: number }[];
}

/** The delivery block in address order; email, phone and instructions never print. */
export const SLIP_ADDRESS_FIELDS = [
  'name',
  'address_line1',
  'address_line2',
  'address_line3',
  'city',
  'county',
  'postcode',
  'country',
] as const;

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 48;

/**
 * The standard fonts cover Windows-1252 only: any other character is written as "?", so a name
 * in another script prints readably and never stops the whole download.
 */
export function printable(font: PDFFont, text: string): string {
  let out = '';
  for (const ch of text.normalize('NFC')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += '?';
    }
  }
  return out;
}

/**
 * SHP-6: one A4 page per order, rendered in memory from what the caller read and handed back as
 * bytes to stream; nothing is written anywhere.
 */
export async function renderPackingSlips(slips: readonly Slip[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const slip of slips) {
    let page: PDFPage = doc.addPage(A4);
    let y = A4[1] - MARGIN;
    const write = (text: string, size: number, font = regular, x = MARGIN) => {
      if (y < MARGIN + size) {
        page = doc.addPage(A4);
        y = A4[1] - MARGIN;
      }
      page.drawText(printable(font, text).slice(0, 120), { x, y, size, font });
    };
    write('Packing slip', 18, bold);
    y -= 28;
    write(`Order ${slip.orderRef}`, 12, bold);
    y -= 16;
    write(`Placed ${formatLondonDate(slip.placedAt)}`, 10);
    y -= 28;
    write('Deliver to', 11, bold);
    y -= 15;
    for (const line of slip.deliverTo ?? ['Buyer details deleted']) {
      write(line, 11);
      y -= 14;
    }
    y -= 16;
    write('Qty', 10, bold);
    write('SKU', 10, bold, MARGIN + 40);
    write('Item', 10, bold, MARGIN + 180);
    y -= 15;
    for (const l of slip.lines) {
      write(String(l.quantity), 10);
      write(l.sku, 10, regular, MARGIN + 40);
      write(l.title.slice(0, 60), 10, regular, MARGIN + 180);
      y -= 14;
    }
  }
  return doc.save();
}
