// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { AmazonMetric, AmazonThresholds } from '../../auth/api.ts';
import { amazonWords } from '../returns.tsx';
import { readSkus } from '../service/rules.ts';
import {
  METRICS,
  dataAge,
  draftOf,
  metricValue,
  rangeOf,
  readThresholds,
  recoveryText,
  share,
  thresholdText,
} from './rules.ts';

const STORED: AmazonThresholds = {
  order_defect_rate: { at_risk: 0.75, critical: 1 },
  late_shipment_rate: { at_risk: 3, critical: 4 },
  cancel_rate: { at_risk: 2, critical: 2.5 },
  valid_tracking_rate: { at_risk: 97, critical: 95 },
  policy_violations: { at_risk: 1, critical: 5 },
};
const metric = (over: Partial<AmazonMetric>): AmazonMetric => ({
  key: 'late_shipment_rate',
  unit: 'percent',
  value: 4.2,
  period: { from: '2026-11-22', to: '2026-12-21' },
  band: 'critical',
  thresholds: { at_risk: 3, critical: 4 },
  recovery: { leaving: 3, on: '2026-12-29' },
  ...over,
});

describe('Amazon metrics in words', () => {
  it('[HLT-1] a rate is bad from its thresholds up, and Valid Tracking Rate below them', () => {
    expect(thresholdText(metric({}))).toEqual({
      main: 'At risk from 3%',
      sub: 'Critical from 4%',
    });
    expect(
      thresholdText({
        key: 'valid_tracking_rate',
        unit: 'percent',
        thresholds: { at_risk: 97, critical: 95 },
      }),
    ).toEqual({ main: 'At risk below 97%', sub: 'Critical below 95%' });
    expect(
      thresholdText({
        key: 'policy_violations',
        unit: 'count',
        thresholds: { at_risk: 1, critical: 1 },
      }),
    ).toEqual({ main: 'Critical from 1' });
    expect(metricValue(0.38, 'percent')).toBe('0.38%');
    expect(metricValue(1200, 'count')).toBe('1,200');
  });

  it('[HLT-1] the range keeps the order of value and thresholds, and stays on the scale', () => {
    const low = rangeOf(metric({}));
    expect(low.atRisk).toBeLessThan(low.critical);
    expect(low.value).toBeGreaterThan(low.critical);
    const vtr = rangeOf({
      key: 'valid_tracking_rate',
      value: 93.8,
      thresholds: { at_risk: 97, critical: 95 },
    });
    expect(vtr.critical).toBeLessThan(vtr.atRisk);
    expect(vtr.value).toBeLessThan(vtr.critical);
    expect(rangeOf(metric({ value: 90 })).value).toBe(100);
    expect(rangeOf(metric({ value: null })).value).toBeNull();
    // Thresholds of 0 or 100 divide by nothing.
    for (const t of [0, 100])
      for (const key of ['cancel_rate', 'valid_tracking_rate'] as const)
        for (const n of Object.values(
          rangeOf({ key, value: 50, thresholds: { at_risk: t, critical: t } }),
        ))
          expect(n).toSatisfy((x: number) => x >= 0 && x <= 100);
  });

  it('[HLT-7] the recovery estimate is worded as the client agreed, or left out', () => {
    expect(recoveryText(metric({}))).toBe(
      '3 late shipments leave the 30-day window by 29/12/2026. With no new late shipments, Late Shipment Rate falls under 3% on 29/12/2026.',
    );
    expect(
      recoveryText(
        metric({
          key: 'valid_tracking_rate',
          thresholds: { at_risk: 97, critical: 95 },
          recovery: { leaving: 1, on: '2026-12-29' },
        }),
      ),
    ).toBe(
      '1 shipment without valid tracking leaves the 30-day window by 29/12/2026. With valid tracking on every new shipment, Valid Tracking Rate reaches 97% on 29/12/2026.',
    );
    expect(recoveryText(metric({ recovery: null }))).toBeUndefined();
    expect(recoveryText(metric({ key: 'policy_violations' }))).toBeUndefined();
  });

  it('[HLT-5] says how old the figures are', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(dataAge('2026-12-22T11:20:00Z', now)).toBe('Updated 40 min ago');
    expect(dataAge('2026-12-22T09:00:00Z', now)).toBe('Updated 3 h ago');
    expect(dataAge('2026-12-19T12:00:00Z', now)).toBe('Updated 3 days ago');
  });

  it('[HLT-6] works out each share from the counts, and never hides one behind 0% or 100%', () => {
    expect(share(3, 12)).toBe('25%');
    expect(share(1, 214)).toBe('<1%');
    expect(share(213, 214)).toBe('>99%');
    expect(share(0, 12)).toBe('0%');
    expect(share(12, 12)).toBe('100%');
    expect(share(0, 0)).toBeUndefined();
  });
});

describe('the thresholds form', () => {
  it('[HLT-1] reads back what is stored, with every metric in it', () => {
    expect(readThresholds(draftOf(STORED))).toEqual({ value: STORED, errors: {} });
    expect(METRICS.map((m) => m.key)).toEqual(Object.keys(STORED));
  });

  it('[HLT-1] amber may not be past red, in either direction', () => {
    const d = draftOf(STORED);
    d.late_shipment_rate.at_risk = '4.01';
    d.valid_tracking_rate.at_risk = '94';
    const r = readThresholds(d);
    expect(r.value).toBeUndefined();
    expect(Object.keys(r.errors)).toEqual([
      'late_shipment_rate.at_risk',
      'valid_tracking_rate.at_risk',
    ]);
    d.late_shipment_rate.at_risk = '4';
    d.valid_tracking_rate.at_risk = '95';
    expect(readThresholds(d).value).toBeDefined();
  });

  it('[HLT-1] a percentage has at most two decimals, and a count is a whole number', () => {
    for (const [text, ok] of [
      ['0.29', true],
      ['3%', true],
      ['0.291', false],
      ['101', false],
      ['-1', false],
      ['', false],
      ['1e1', false],
    ] as const) {
      const d = draftOf(STORED);
      d.cancel_rate = { at_risk: '0', critical: text };
      expect(readThresholds(d).value !== undefined, text).toBe(ok);
    }
    for (const text of ['0', '1.5', '1001']) {
      const d = draftOf(STORED);
      d.policy_violations = { at_risk: '1', critical: text };
      expect(readThresholds(d).errors['policy_violations.critical'], text).toContain('whole');
    }
  });
});

describe('small helpers', () => {
  it('[CS-5] reads excluded SKUs one a line, once each, inside the server’s limits', () => {
    expect(readSkus(' A-1 \n\nB 2\r\nA-1')).toEqual({ skus: ['A-1', 'B 2'], error: undefined });
    expect(readSkus('x'.repeat(101)).error).toContain('100 characters');
    expect(readSkus(Array.from({ length: 501 }, (_, i) => String(i)).join('\n')).error).toContain(
      '501',
    );
  });

  it('[ORD-7] shows Amazon’s codes as words and leaves plain text alone', () => {
    expect(amazonWords('CR-UNWANTED_ITEM')).toBe('Unwanted item');
    expect(amazonWords('DEFECTIVE')).toBe('Defective');
    expect(amazonWords('No longer needed')).toBe('No longer needed');
  });
});
