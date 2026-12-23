import { describe, expect, it } from 'vitest';
import { cleanPublicText, hasContacts } from './contacts.ts';

describe('public text without a way to reach the buyer (DP-5, DP-8, CS-3)', () => {
  it('[DP-8] an email address and a phone number go, however its digits are parted', () => {
    for (const phone of ['07700 900123', '07700.900.123', '+44 (0)7700-900 123', '07700900123']) {
      expect(cleanPublicText(`Ring ${phone} now`)).toBe('Ring [removed] now');
      expect(hasContacts(`Ring ${phone} now`)).toBe(true);
    }
    expect(cleanPublicText('Write to PIIMARK-a@example.test.')).toBe('Write to [removed].');
    expect(hasContacts('Write to PIIMARK-a@example.test.')).toBe(true);
  });

  it('[DP-8] prices, dates and order counts stay', () => {
    const text = '3 of 12 broke on 12.12.2026, £10.50 back. Order 4021';
    expect(cleanPublicText(text)).toBe(text);
    expect(hasContacts(text)).toBe(false);
  });

  it('[DP-5] a name goes as a whole word, in any case, and no other word with it', () => {
    const name = 'PIIMARK-j.smith_88*';
    expect(cleanPublicText(`Thanks ${name}, piimark-J.SMITH_88*!`, name)).toBe(
      'Thanks [removed], [removed]!',
    );
    expect(cleanPublicText('Sam sent the same Samsung to sam.', 'sam')).toBe(
      '[removed] sent the same Samsung to [removed].',
    );
    expect(cleanPublicText('Zoë zoëtrope', 'zoë')).toBe('[removed] zoëtrope');
    // Beside a letter of two code units it is part of a longer word; beside an emoji it is not.
    expect(cleanPublicText('sam\u{1D44E} \u{1D44E}sam sam\u{1F600}sam', 'Sam')).toBe(
      'sam\u{1D44E} \u{1D44E}sam [removed]\u{1F600}[removed]',
    );
    // Nothing to look for: the text stays.
    expect(cleanPublicText('Thank you', ' ')).toBe('Thank you');
  });

  it('[DP-5] cleaning twice changes nothing more', () => {
    const once = cleanPublicText('jan: jan@example.test or 07700.900.123', 'jan');
    expect(once).toBe('[removed]: [removed] or [removed]');
    expect(cleanPublicText(once, 'jan')).toBe(once);
    expect(cleanPublicText('removed: ask removed', 'removed')).toBe('[removed]: ask [removed]');
    expect(cleanPublicText('[removed]: ask [removed]', 'removed')).toBe('[removed]: ask [removed]');
  });
});
