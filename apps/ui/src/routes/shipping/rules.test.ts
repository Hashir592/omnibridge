import { describe, expect, it } from 'vitest';
import type { CarrierAccount, DeskRow, LabelBatchItem } from '../../auth/api.ts';
import { evriCodeFrom, parsePounds } from '../connections/rules.ts';
import {
  REFUSAL,
  TRACKING_SENT,
  choiceKey,
  conditionText,
  isSuggested,
  itemText,
  parsePrefixes,
  serviceNote,
  serviceOptions,
  shipTogetherDefaults,
  splitParcels,
  startingChoice,
} from './rules.ts';

const EVRI = '0c0a1e9d-0000-4000-8000-0000000000e1';
const DPD = '0c0a1e9d-0000-4000-8000-0000000000d1';

const carriers: CarrierAccount[] = [
  {
    id: EVRI,
    provider: 'evri',
    display_name: 'Evri · demo',
    company_id: '0c0a1e9d-0000-4000-8000-0000000000c1',
    status: 'active',
    services: [
      { code: 'standard', name: 'Evri Standard', rank: 0, level: 'standard' },
      { code: 'signature', name: 'Evri Signature', rank: 1, level: 'standard' },
      { code: 'next_day', name: 'Evri Next Day', rank: 2, level: 'next_day' },
    ],
  },
  {
    id: DPD,
    provider: 'dpd',
    display_name: 'DPD · demo',
    company_id: '0c0a1e9d-0000-4000-8000-0000000000c2',
    status: 'needs_reauth',
    services: [{ code: 'next_day', name: 'DPD Next Day', rank: 2, level: 'next_day' }],
  },
];

function row(over: Partial<DeskRow> = {}): DeskRow {
  return {
    order_id: '0c0a1e9d-0000-4000-8000-000000000101',
    order_ref: 'W18400',
    provider: 'website',
    channel_account_id: '0c0a1e9d-0000-4000-8000-0000000000a1',
    company_id: '0c0a1e9d-0000-4000-8000-0000000000c1',
    placed_at: '2026-10-19T09:00:00.000Z',
    ship_by: '2026-10-21T09:00:00.000Z',
    item_count: 1,
    total_gross_pence: 1299,
    flags: [],
    buyer: { name: 'J. S***', postcode: 'G2' },
    group: null,
    same_buyer_dispatched: null,
    delivery_service: null,
    default_weight_g: 490,
    suggestion: {
      carrier_account_id: EVRI,
      service_code: 'standard',
      rule_id: '0c0a1e9d-0000-4000-8000-0000000000f1',
      rule_name: 'Everything else by Evri Standard',
    },
    partial_dispatch: false,
    lines: [],
    ...over,
  };
}

describe('desk service choice', () => {
  it('[SHP-3] starts from the rule that matched, and a change by the user is an override', () => {
    const c = startingChoice(row(), carriers);
    expect(c).toEqual({ carrierId: EVRI, serviceCode: 'standard' });
    expect(isSuggested(row(), c)).toBe(true);
    expect(isSuggested(row(), { carrierId: EVRI, serviceCode: 'next_day' })).toBe(false);
  });

  it('[SHP-3] a rule pointing at an account that needs re-authorising falls back to one that can ship', () => {
    const r = row({
      suggestion: {
        carrier_account_id: DPD,
        service_code: 'next_day',
        rule_id: '0c0a1e9d-0000-4000-8000-0000000000f2',
        rule_name: 'Heavy parcels go DPD',
      },
    });
    expect(startingChoice(r, carriers)).toEqual({ carrierId: EVRI, serviceCode: 'standard' });
  });

  it('[SHP-1] every carrier account is offered; one that cannot ship now is shown but disabled', () => {
    const opts = serviceOptions(carriers);
    expect(opts).toHaveLength(4);
    const dpd = opts.find(
      (o) => o.value === choiceKey({ carrierId: DPD, serviceCode: 'next_day' }),
    );
    expect(dpd).toMatchObject({ disabled: true, note: 'needs re-authorising' });
  });
});

describe('parcels and Ship together', () => {
  it('[SHP-2] a weight splits over the parcels in whole grams and adds up exactly', () => {
    expect(splitParcels(1000, 3)).toEqual([
      { weight_g: 334 },
      { weight_g: 333 },
      { weight_g: 333 },
    ]);
    expect(splitParcels(1000, 1)).toEqual([{ weight_g: 1000 }]);
    expect(splitParcels(2, 5).every((p) => p.weight_g >= 1)).toBe(true);
  });

  it('[SHP-9] the members’ items plus one packaging allowance, and the highest service any needs', () => {
    const a = row({ default_weight_g: 490 });
    const b = row({
      order_id: '0c0a1e9d-0000-4000-8000-000000000102',
      default_weight_g: 830,
      suggestion: {
        carrier_account_id: EVRI,
        service_code: 'next_day',
        rule_id: '0c0a1e9d-0000-4000-8000-0000000000f3',
        rule_name: 'Next day buyers',
      },
    });
    const d = shipTogetherDefaults([a, b], carriers, 150);
    expect(d.grams).toBe(340 + 680 + 150);
    expect(d.choice).toEqual({ carrierId: EVRI, serviceCode: 'next_day' });
    expect(d.neededRank).toBe(2);
  });

  it('[SHP-9][ORD-9] Ship together starts with a service as fast as the fastest one a buyer paid for', () => {
    const paid = (level: DeskRow['delivery_service'], n = 1) =>
      row({ order_id: `0c0a1e9d-0000-4000-8000-00000000020${String(n)}`, delivery_service: level });
    const starts = (
      members: DeskRow[],
      services: CarrierAccount['services'] | undefined = carriers[0]?.services,
    ) =>
      shipTogetherDefaults(
        members,
        carriers.map((c) => (c.id === EVRI ? { ...c, services: services ?? [] } : c)),
        150,
      ).choice?.serviceCode;
    const standard = paid({ code: 'STANDARD', level: 'standard' }, 1);
    const nextDay = paid({ code: 'NEXT_DAY', level: 'next_day' }, 2);
    expect(starts([standard, nextDay])).toBe('next_day');
    expect(starts([standard, standard])).toBe('standard');
    // Quicker than standard is met by the slowest service that is quick enough.
    expect(starts([standard, paid({ code: 'EXPEDITED', level: 'expedited' }, 3)])).toBe('next_day');
    // No carrier here does the same day: the fastest there is.
    expect(starts([standard, paid({ code: 'SAME_DAY', level: 'same_day' }, 4)])).toBe('next_day');
    // Nothing is guessed from a code we do not know, an order without one, or a booked day.
    const unknown = paid({ code: 'SOMETHING_NEW', level: null }, 5);
    const booked = paid({ code: 'SCHEDULED', level: 'scheduled' }, 6);
    expect(starts([unknown, paid(null, 7), booked])).toBe('standard');
    // A rule that asks for more than the buyers paid for still counts.
    const ruled = row({
      suggestion: {
        carrier_account_id: EVRI,
        service_code: 'signature',
        rule_id: '0c0a1e9d-0000-4000-8000-0000000000f3',
        rule_name: 'Signed for',
      },
    });
    expect(starts([ruled, standard])).toBe('signature');
    // Nothing is fast enough, and nothing faster than what the rule asks for: the rule's stays.
    const slow = carriers[0]?.services.filter((s) => s.code !== 'next_day');
    expect(starts([ruled, nextDay], slow)).toBe('signature');
    // Nothing to choose from is nothing chosen.
    expect(starts([nextDay], [])).toBeUndefined();
  });
});

describe('plain words', () => {
  const item = (over: Partial<LabelBatchItem>): LabelBatchItem => ({
    order_id: '0c0a1e9d-0000-4000-8000-000000000101',
    order_ref: 'W18400',
    shipment_id: null,
    state: 'queued',
    tracking_number: null,
    refusal: null,
    error: null,
    ...over,
  });

  it('[SHP-2] a carrier failure shows its own message and its code', () => {
    expect(
      itemText(
        item({
          state: 'failed',
          error: { code: 'E1022', message: 'A parcel is over the limit.', fields: [] },
        }),
      ),
    ).toBe('A parcel is over the limit. (carrier code E1022)');
    expect(itemText(item({ state: 'created', tracking_number: 'H00YDA0000000614' }))).toBe(
      'Tracking H00YDA0000000614',
    );
  });

  it('[SHP-2] every refusal code has its own plain sentence', () => {
    for (const text of Object.values(REFUSAL)) expect(text).toMatch(/^[A-Z].*\.$/);
    expect(itemText(item({ state: 'refused', refusal: 'address_not_confirmed' }))).toBe(
      REFUSAL.address_not_confirmed,
    );
  });

  it('[SHP-5] a void after tracking went out is refused in plain words', () => {
    expect(TRACKING_SENT).toBe(
      'Tracking was already sent to the channel, so this label can no longer be voided here.',
    );
  });

  it('[SHP-3] a rule’s conditions read as one sentence', () => {
    expect(
      conditionText(
        { provider: 'ebay', weight_min_g: 2000, postcode_prefixes: ['IV', 'KW'] },
        () => 'acc',
        () => 'co',
      ),
    ).toBe('eBay orders, 2.00 kg or more, postcodes starting IV, KW');
    expect(
      conditionText(
        {},
        () => '',
        () => '',
      ),
    ).toBe('Every order');
  });

  it('[SHP-3] postcode starts are upper-cased, de-duplicated and checked', () => {
    expect(parsePrefixes('iv, kw1 IV')).toEqual(['IV', 'KW1']);
    expect(parsePrefixes('')).toEqual([]);
    expect(parsePrefixes('ABCDE')).toBeNull();
  });
});

describe('carrier setup', () => {
  it('[EVRI-2] the code is read from the bare code or the whole address bar', () => {
    const code = '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';
    expect(evriCodeFrom(code)).toBe(code);
    expect(evriCodeFrom(`https://example.test/cb?state=x&code=${code}`)).toBe(code);
    expect(evriCodeFrom('not a code')).toBeNull();
    expect(evriCodeFrom('https://example.test/cb?code=%E0%A4%A')).toBeNull();
  });

  it('[SHP-7] a label cost in pounds becomes whole pence, never a float', () => {
    expect(parsePounds('2.89')).toBe(289);
    expect(parsePounds('£3')).toBe(300);
    expect(parsePounds('2.5')).toBe(250);
    expect(parsePounds('2.899')).toBeNull();
  });
});

describe('paid delivery on single and shared labels', () => {
  const suggestion = row().suggestion;
  if (!suggestion) throw new Error('A shipping rule is required for these examples.');
  const paid = (level: NonNullable<DeskRow['delivery_service']>['level']) =>
    row({ delivery_service: { code: 'TEST', level } });
  it('[SHP-3][ORD-9] one order uses the simplest fast enough service from the same carrier first', () => {
    const offers = carriers.map((c) => ({
      ...c,
      status: 'active' as const,
      services:
        c.id === EVRI
          ? [
              ...c.services,
              { code: 'express', name: 'Express', rank: 1, level: 'expedited' as const },
            ]
          : c.services,
    }));
    expect(startingChoice(paid('expedited'), offers)).toEqual({
      carrierId: EVRI,
      serviceCode: 'express',
    });
    expect(startingChoice(paid('next_day'), offers)).toEqual({
      carrierId: EVRI,
      serviceCode: 'next_day',
    });
    const other = offers.map((c) =>
      c.id === EVRI ? { ...c, services: c.services.filter((s) => s.level !== 'next_day') } : c,
    );
    expect(startingChoice(paid('next_day'), other)).toEqual({
      carrierId: DPD,
      serviceCode: 'next_day',
    });
  });
  it('[SHP-3][SHP-9] two standard orders keep an economy rule, as do ordinary single labels', () => {
    const cheap = carriers.map((c) => ({
      ...c,
      services: [
        { code: 'budget', name: 'Budget', level: 'economy' as const, rank: 0 },
        ...c.services,
      ],
    }));
    const ordinary = (level: NonNullable<DeskRow['delivery_service']>['level']) =>
      row({ ...paid(level), suggestion: { ...suggestion, service_code: 'budget' } });
    const a = ordinary('standard');
    const b = { ...ordinary('standard'), order_id: '0c0a1e9d-0000-4000-8000-000000000102' };
    expect(shipTogetherDefaults([a, b], cheap, 100).choice?.serviceCode).toBe('budget');
    for (const level of ['economy', 'standard', 'scheduled', null] as const) {
      expect(startingChoice(ordinary(level), cheap)?.serviceCode).toBe('budget');
      expect(shipTogetherDefaults([ordinary(level), b], cheap, 100).choice?.serviceCode).toBe(
        'budget',
      );
    }
  });
  it('[SHP-3] a fallback for an unavailable rule is not a manual override', () => {
    const order = row({
      suggestion: { ...suggestion, carrier_account_id: DPD, service_code: 'next_day' },
    });
    expect(
      serviceNote(order, carriers, choiceKey({ carrierId: EVRI, serviceCode: 'standard' })),
    ).toBe('The service in your rule is unavailable.');
  });
  it('[SHP-3] if same day is unavailable use the fastest offered but keep an equally fast rule', () => {
    expect(startingChoice(paid('same_day'), carriers)?.serviceCode).toBe('next_day');
    const slow = carriers.map((c) => ({
      ...c,
      services: c.services.filter((s) => s.level === 'standard'),
    }));
    const signed = row({
      ...paid('same_day'),
      suggestion: { ...suggestion, service_code: 'signature' },
    });
    expect(startingChoice(signed, slow)?.serviceCode).toBe('signature');
  });
});
