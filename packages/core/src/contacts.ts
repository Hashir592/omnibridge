const REMOVED = '[removed]';

/**
 * A buyer may type a way to reach them into a public comment; db-main never holds one
 * (invariant 6), so an email address or a phone number is taken out before it is stored.
 */
export const withoutContacts = (text: string): string =>
  text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]*[^\s@.,;:!?)]/g, REMOVED)
    .replace(/\+?\d(?:[\s().-]*\d){9,14}/g, REMOVED);

/** Whether a text holds an email address, a phone number or another number as long as one. */
export const hasContacts = (text: string): boolean => withoutContacts(text) !== text;

const fold = (s: string) => s.toUpperCase().toLowerCase();

/**
 * Public text as db-main may hold it: no way to reach a person, nor the buyer's own `name` as a
 * whole word, in any case. Cleaning it again changes nothing.
 */
export function cleanPublicText(text: string, name = ''): string {
  const word = name.trim();
  if (word === '') return withoutContacts(text);
  const wanted = fold(word);
  let out = '';
  for (let at = 0; at < text.length;) {
    // What was taken out before stays as it is, also when the name is a word of it.
    if (text.startsWith(REMOVED, at)) {
      out += REMOVED;
      at += REMOVED.length;
      continue;
    }
    const end = at + word.length;
    // Two code units on either side: a letter may take both.
    const whole =
      fold(text.slice(at, end)) === wanted &&
      !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, at - 2), at)) &&
      !/^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2));
    out += whole ? REMOVED : text.charAt(at);
    at = whole ? end : at + 1;
  }
  return withoutContacts(out);
}
