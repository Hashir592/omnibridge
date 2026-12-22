import { ProviderParserError } from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { parseFeedbackReport } from './feedback-report.ts';

const HEADER = 'Date\tRating\tComments\tYour Response\tOrder ID\tRater Email';
const file = (...rows: string[]) => [HEADER, ...rows].join('\r\n');

describe('the seller feedback report (CS-4, HLT-6)', () => {
  it('[CS-4] reads the day, stars, comment and order of each feedback', () => {
    const rows = parseFeedbackReport(
      file(
        '20/12/26\t5\tArrived next day\t\t026-0000001-0000001\tPIIMARK-a@example.test',
        '01/02/2026\t2\t\tSorry\t026-0000002-0000002\tPIIMARK-b@example.test',
      ),
    );
    expect(rows).toEqual([
      {
        leftOn: '2026-12-20',
        stars: 5,
        comment: 'Arrived next day',
        orderId: '026-0000001-0000001',
      },
      { leftOn: '2026-02-01', stars: 2, comment: null, orderId: '026-0000002-0000002' },
    ]);
  });

  it('[HLT-6][DP-8] the rater’s email never leaves the parser, nor an email or phone number in a comment', () => {
    const rows = parseFeedbackReport(
      file(
        '20/12/26\t1\tCall me on 07700 900123 or PIIMARK-c@example.test please, 3 of 12 broke\t\t026-0000003-0000003\tPIIMARK-d@example.test',
      ),
    );
    expect(JSON.stringify(rows)).not.toMatch(/PIIMARK|example\.test|900123/);
    expect(rows[0]?.comment).toBe('Call me on [removed] or [removed] please, 3 of 12 broke');
  });

  it('[CS-4] an empty report has no feedback', () => {
    expect(parseFeedbackReport(file())).toEqual([]);
  });

  it('[HLT-4] a missing column or an impossible row fails to parse and names the field only', () => {
    for (const bad of [
      '',
      'Date\tRating\n20/12/26\t5',
      file('20/12/26\t9\tx\t\t026-0000001-0000001\t'),
      file('31/02/26\t5\tx\t\t026-0000001-0000001\t'),
      file('20/12/26\t5\tPIIMARK\t\tnot-an-order\t'),
    ]) {
      expect(() => parseFeedbackReport(bad)).toThrow(ProviderParserError);
      expect(() => parseFeedbackReport(bad)).not.toThrow(/PIIMARK/);
    }
  });
});
