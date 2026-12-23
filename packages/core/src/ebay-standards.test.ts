import { describe, expect, it } from 'vitest';
import { withoutContacts } from './contacts.ts';
import { ebayLevelChange, nextEbayEvaluation } from './ebay-standards.ts';

describe("eBay's seller levels (HLT-2, HLT-4)", () => {
  it('[HLT-4] a lower level is worse and a higher one better; the first reading alerts only below standard', () => {
    expect(ebayLevelChange('top_rated', 'above_standard')).toBe('worse');
    expect(ebayLevelChange('above_standard', 'below_standard')).toBe('worse');
    expect(ebayLevelChange('below_standard', 'above_standard')).toBe('better');
    expect(ebayLevelChange('top_rated', 'top_rated')).toBeUndefined();
    expect(ebayLevelChange(undefined, 'below_standard')).toBe('worse');
    expect(ebayLevelChange(undefined, 'above_standard')).toBeUndefined();
    // No figure now says nothing about the one before.
    expect(ebayLevelChange('top_rated', null)).toBeUndefined();
    expect(ebayLevelChange(null, 'below_standard')).toBe('worse');
  });

  it('[HLT-2] the next evaluation is around the 20th of the month eBay projects', () => {
    expect(nextEbayEvaluation('2027-01')).toBe('2027-01-20');
    expect(nextEbayEvaluation(null)).toBeNull();
  });

  it('[DP-8] an email address or a phone number is taken out of a comment', () => {
    expect(withoutContacts('Ring 07700 900123 or PIIMARK-a@example.test, 3 of 12 broke')).toBe(
      'Ring [removed] or [removed], 3 of 12 broke',
    );
  });
});
