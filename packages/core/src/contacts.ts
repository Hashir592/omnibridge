/**
 * A buyer may type a way to reach them into a public comment; db-main never holds one
 * (invariant 6), so an email address or a phone number is taken out before it is stored.
 */
export const withoutContacts = (text: string): string =>
  text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]*[^\s@.,;:!?)]/g, '[removed]')
    .replace(/\+?\d(?:[\s()-]*\d){9,14}/g, '[removed]');
