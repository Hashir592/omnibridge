import { ProviderParserError } from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { parseHealthReport as parse } from './health-report.ts';

const parseHealthReport = (body: unknown) =>
  parse(typeof body === 'string' ? body : JSON.stringify(body));

const UK = 'A1F83G8C2ARO7P';
const range = (from: string, to: string) => ({
  reportingDateRange: { reportingDateFrom: `${from}T00:00Z`, reportingDateTo: `${to}T23:59Z` },
});
const violations = (defectsCount: number) => ({
  ...range('2026-06-24', '2026-12-20'),
  defectsCount,
  status: 'GOOD',
  targetValue: 0,
  targetCondition: 'EQUALS',
});
const defects = (orderCount: number, count: number) => ({
  ...range('2026-10-06', '2026-12-04'),
  orderCount,
  orderWithDefects: { count, status: 'GOOD' },
  rate: orderCount === 0 ? 0 : count / orderCount,
});

/** The published schema (accountHealthReport-2020-11-18.json) with made-up figures. */
const metrics = (over: object = {}) => ({
  marketplaceId: UK,
  lateShipmentRate: { ...range('2026-11-21', '2026-12-20'), orderCount: 1000, rate: 0.03203973 },
  orderDefectRate: { mfn: defects(300, 3), afn: defects(700, 2) },
  validTrackingRate: { ...range('2026-11-11', '2026-12-10'), shipmentCount: 900, rate: 0.9529 },
  preFulfillmentCancellationRate: {
    ...range('2026-12-14', '2026-12-20'),
    orderCount: 200,
    rate: 0.005,
  },
  accountHealthRating: { ahrStatus: 'GREAT', ...range('2026-06-24', '2026-12-20') },
  listingPolicyViolations: violations(1),
  productAuthenticityCustomerComplaints: violations(0),
  productConditionCustomerComplaints: violations(2),
  productSafetyCustomerComplaints: violations(0),
  receivedIntellectualPropertyComplaints: violations(0),
  restrictedProductPolicyViolations: violations(0),
  suspectedIntellectualPropertyViolations: violations(0),
  foodAndProductSafetyIssues: violations(0),
  otherPolicyViolations: violations(0),
  ...over,
});
const report = (over: object = {}, status = 'NORMAL') => ({
  accountStatuses: [
    { marketplaceId: 'A1PA6795UKMFR9', status: 'DEACTIVATED' },
    { marketplaceId: UK, status },
  ],
  performanceMetrics: [{ ...metrics(), marketplaceId: 'A1PA6795UKMFR9' }, metrics(over)],
});

describe('the seller performance report (HLT-1, HLT-4)', () => {
  it('[HLT-1] reads the UK account status, rating and five metrics, in percent to two decimals', () => {
    expect(parseHealthReport(report())).toEqual({
      status: 'normal',
      rating: 'good',
      metrics: {
        order_defect_rate: { value: 0.5, from: '2026-10-06', to: '2026-12-04' },
        late_shipment_rate: { value: 3.2, from: '2026-11-21', to: '2026-12-20' },
        cancel_rate: { value: 0.5, from: '2026-12-14', to: '2026-12-20' },
        valid_tracking_rate: { value: 95.29, from: '2026-11-11', to: '2026-12-10' },
        policy_violations: { value: 3, from: null, to: null },
      },
    });
  });

  it('[HLT-1] with no orders in the period a rate has no figure, never 0%', () => {
    const none = parseHealthReport(
      report({
        orderDefectRate: { mfn: defects(0, 0), afn: defects(0, 0) },
        lateShipmentRate: { ...range('2026-11-21', '2026-12-20'), orderCount: 0, rate: 0 },
        validTrackingRate: { ...range('2026-11-11', '2026-12-10'), shipmentCount: 0 },
      }),
    ).metrics;
    expect(none.order_defect_rate.value).toBeNull();
    expect(none.late_shipment_rate.value).toBeNull();
    expect(none.valid_tracking_rate.value).toBeNull();
  });

  it('[HLT-1] the cancel rate is read under both names Amazon has published', () => {
    const { preFulfillmentCancellationRate: rate, ...rest } = metrics();
    const old = { ...report(), performanceMetrics: [{ ...rest, prefulfillmentCancelRate: rate }] };
    expect(parseHealthReport(old).metrics.cancel_rate.value).toBe(0.5);
  });

  it('[HLT-1] a warned rating is amber, and one we do not know is left out', () => {
    const rated = (ahrStatus: string) =>
      parseHealthReport(report({ accountHealthRating: { ahrStatus } })).rating;
    expect(rated('WARNED')).toBe('at_risk');
    expect(rated('SOMETHING_NEW')).toBeNull();
  });

  it('[HLT-4] a changed format fails to parse and names the field, never a value', () => {
    for (const bad of [
      {},
      report({ lateShipmentRate: undefined }),
      report({ preFulfillmentCancellationRate: undefined }),
      report({}, 'PIIMARK-NEW'),
      { ...report(), performanceMetrics: [] },
      'PIIMARK-not-json',
    ]) {
      let failure: unknown;
      try {
        parseHealthReport(bad);
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(ProviderParserError);
      expect(String(failure)).not.toContain('PIIMARK');
    }
  });
});
