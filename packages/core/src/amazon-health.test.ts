import { describe, expect, it } from 'vitest';
import {
  AMAZON_HEALTH_DEFAULTS,
  amazonBand,
  amazonBandChanges,
  lateShipmentRecovery,
  type AmazonMetricValues,
} from './amazon-health.ts';

const T = AMAZON_HEALTH_DEFAULTS;
const values = (over: Partial<AmazonMetricValues> = {}): AmazonMetricValues => ({
  order_defect_rate: 0.2,
  late_shipment_rate: 1,
  cancel_rate: 0.5,
  valid_tracking_rate: 99,
  policy_violations: 0,
  ...over,
});

describe('Amazon health bands (HLT-1, HLT-4)', () => {
  it('[HLT-1] a metric that should stay low turns amber and red from its thresholds up', () => {
    const lsr = (v: number) => amazonBand('late_shipment_rate', v, T);
    expect(T.late_shipment_rate.critical).toBe(4);
    expect(lsr(T.late_shipment_rate.at_risk - 0.01)).toBe('good');
    expect(lsr(T.late_shipment_rate.at_risk)).toBe('at_risk');
    expect(lsr(3.99)).toBe('at_risk');
    expect(lsr(4)).toBe('critical');
  });

  it('[HLT-1] Valid Tracking Rate turns amber and red below its thresholds', () => {
    const vtr = (v: number) => amazonBand('valid_tracking_rate', v, T);
    expect(T.valid_tracking_rate.critical).toBe(95);
    expect(vtr(T.valid_tracking_rate.at_risk)).toBe('good');
    expect(vtr(T.valid_tracking_rate.at_risk - 0.01)).toBe('at_risk');
    expect(vtr(95)).toBe('at_risk');
    expect(vtr(94.99)).toBe('critical');
  });

  it('[HLT-1] a metric with no figure has no band', () => {
    expect(amazonBand('order_defect_rate', null, T)).toBeNull();
  });

  it('[HLT-4] the changes between two readings, each with its new band', () => {
    expect(
      amazonBandChanges(
        values({ late_shipment_rate: 4.5, cancel_rate: 2.2 }),
        values({ order_defect_rate: 0.9, cancel_rate: 2.3 }),
        T,
      ),
    ).toEqual([
      { metric: 'order_defect_rate', from: 'good', to: 'at_risk' },
      { metric: 'late_shipment_rate', from: 'critical', to: 'good' },
    ]);
  });

  it('[HLT-4] on the first reading only what is not good is a change', () => {
    expect(amazonBandChanges(undefined, values({ policy_violations: 5 }), T)).toEqual([
      { metric: 'policy_violations', from: 'good', to: 'critical' },
    ]);
  });

  it('[HLT-4] a figure Amazon leaves out is not a change; one that comes back bad is never missed', () => {
    const none = values({ late_shipment_rate: null });
    const bad = values({ late_shipment_rate: 5 });
    expect(amazonBandChanges(bad, none, T)).toEqual([]);
    expect(amazonBandChanges(none, values(), T)).toEqual([]);
    expect(amazonBandChanges(none, bad, T)).toEqual([
      { metric: 'late_shipment_rate', from: 'good', to: 'critical' },
    ]);
  });
});

describe('when the Late Shipment Rate recovers (HLT-7)', () => {
  const input = {
    value: 5,
    period: { from: '2026-11-20', to: '2026-12-19' },
    lateDays: ['2026-11-20', '2026-11-22', '2026-12-10', '2026-12-10', '2026-12-18'],
    thresholds: AMAZON_HEALTH_DEFAULTS,
    readOn: '2026-12-20',
    today: '2026-12-20',
  };
  const recovery = (over: object = {}) => lateShipmentRecovery({ ...input, ...over });

  it('[HLT-7] counts the late orders that leave the window until the rate is under amber', () => {
    // 5% on 5 late orders: with 3 left it is 3%, under 3.2. The second leaves on day 3.
    expect(recovery()).toEqual({ leaving: 2, on: '2026-12-23' });
  });

  it('[HLT-7] aims at amber, so an amber rate has a date too', () => {
    expect(recovery({ value: 3.5 })).toEqual({ leaving: 1, on: '2026-12-21' });
  });

  it('[HLT-7] says nothing when the rate is green or unknown, when the late orders are not ours, or for an old reading', () => {
    expect(recovery({ value: 3.1 })).toBeNull();
    expect(recovery({ value: null })).toBeNull();
    expect(recovery({ lateDays: [] })).toBeNull();
    expect(recovery({ lateDays: ['2026-11-19'] })).toBeNull();
    expect(recovery({ today: '2026-12-24' })).toBeNull();
    // A threshold no rate can get under.
    const never = { ...AMAZON_HEALTH_DEFAULTS, late_shipment_rate: { at_risk: 0, critical: 4 } };
    expect(recovery({ thresholds: never })).toBeNull();
  });
});
