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

/**
 * Public text as db-main may hold it: no way to reach a person, nor the buyer's own `name` as a
 * whole word, in any case. Cleaning it again changes nothing.
 */
export function cleanPublicText(text: string, name = ''): string {
  const word = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (word === '') return withoutContacts(text);
  // What was taken out before stays as it is, also when the name is a word of it.
  const found = new RegExp(`\\[removed\\]|(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'giu');
  return withoutContacts(text.replace(found, REMOVED));
}
