/** UK display formats (NFR-9). Money arrives as integer pence and never passes through a float. */

const LONDON = 'Europe/London';

const dateFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: LONDON }); // YYYY-MM-DD
const intFmt = new Intl.NumberFormat('en-GB');

/** 123456 → "£1,234.56"; -500 → "−£5.00". */
export function formatPence(pence: number): string {
  const neg = pence < 0;
  const abs = Math.abs(Math.trunc(pence));
  const pounds = Math.trunc(abs / 100);
  const pennies = String(abs % 100).padStart(2, '0');
  return `${neg ? '−' : ''}£${intFmt.format(pounds)}.${pennies}`;
}

export function formatInt(n: number): string {
  return intFmt.format(n);
}

/**
 * EBAY-10: an eBay listing's data age once it is over 6 hours old ("Read 7 h ago", "Read 3 days
 * ago"); null while it is fresh, for other channels, or when it was never read.
 */
export function listingDataAge(
  l: { provider: string; channel_read_at: string | null },
  now = Date.now(),
): string | null {
  if (l.provider !== 'ebay' || !l.channel_read_at) return null;
  const h = Math.floor((now - Date.parse(l.channel_read_at)) / 3_600_000);
  if (h < 6) return null;
  return h < 48 ? `Read ${String(h)} h ago` : `Read ${String(Math.floor(h / 24))} days ago`;
}

/** A count under F-09's cap: "1,234", or "10,000+" once the server stopped counting. */
export function formatCount(c: { total: number; capped: boolean }): string {
  return `${intFmt.format(c.total)}${c.capped ? '+' : ''}`;
}

/** UTC ISO → "18/10/2026" in London time. */
/** Today's London calendar day as YYYY-MM-DD, for file names. */
export function londonDayKey(now = new Date()): string {
  return dayKeyFmt.format(now);
}

export function formatDate(iso: string): string {
  return dateFmt.format(new Date(iso));
}

/** UTC ISO → "14:05" in London time. */
export function formatTime(iso: string): string {
  return timeFmt.format(new Date(iso));
}

export function formatDateTime(iso: string): string {
  return `${formatDate(iso)} ${formatTime(iso)}`;
}

function dayNumber(d: Date): number {
  return Date.parse(`${dayKeyFmt.format(d)}T00:00:00Z`) / 86_400_000;
}

/** "Overdue today" or "Overdue 3 days" for a ship-by that has passed (London calendar days). */
export function overdueText(iso: string, now = new Date()): string {
  const late = -daysFromToday(iso, now);
  if (late <= 0) return 'Overdue today';
  return `Overdue ${String(late)} day${late === 1 ? '' : 's'}`;
}

/** "14:05" today, "Yesterday", else "18/10/2026", for the time beside a list row. */
export function formatWhen(iso: string, now = new Date()): string {
  const d = daysFromToday(iso, now);
  return d === 0 ? formatTime(iso) : d === -1 ? 'Yesterday' : formatDate(iso);
}

/** Whole London calendar days from today to the given instant (negative = past). */
export function daysFromToday(iso: string, now = new Date()): number {
  return dayNumber(new Date(iso)) - dayNumber(now);
}
