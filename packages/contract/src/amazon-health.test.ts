import { describe, expect, it } from 'vitest';
import {
  AMAZON_METRICS,
  AmazonFeedbackSchema,
  AmazonHealthCardSchema,
  AmazonThresholdsSchema,
  amazonHealthRoutes,
  getAmazonHealth,
  updateAmazonThresholds,
  updateReviewRequests,
} from './index.ts';

const thresholds = {
  order_defect_rate: { at_risk: 0.8, critical: 1 },
  late_shipment_rate: { at_risk: 3.2, critical: 4 },
  cancel_rate: { at_risk: 2, critical: 2.5 },
  valid_tracking_rate: { at_risk: 96, critical: 95 },
  policy_violations: { at_risk: 1, critical: 5 },
};

describe('the Amazon health contract (T-1802)', () => {
  it('[AT-22][HLT-3] a card holds Amazon figures only, and every path says amazon', () => {
    const names = JSON.stringify([Object.keys(AmazonHealthCardSchema.shape), AMAZON_METRICS]);
    expect(names).not.toMatch(/ebay|seller_level|defect_rate_projected/i);
    for (const route of amazonHealthRoutes) expect(route.path).toContain('/amazon');
    expect(getAmazonHealth).toMatchObject({ tab: 'account-health', companyScoped: true });
  });

  it('[HLT-1] only an admin edits the thresholds, as a whole form in the right order', () => {
    expect(updateAmazonThresholds.adminOnly).toBe(true);
    const ok = (over: object) =>
      AmazonThresholdsSchema.safeParse({ ...thresholds, ...over }).success;
    expect(ok({})).toBe(true);
    expect(ok({ late_shipment_rate: { at_risk: 5, critical: 4 } })).toBe(false);
    expect(ok({ valid_tracking_rate: { at_risk: 94, critical: 95 } })).toBe(false);
    expect(ok({ cancel_rate: undefined })).toBe(false);
    expect(ok({ ebay_defect_rate: { at_risk: 1, critical: 2 } })).toBe(false);
  });

  it('[HLT-6][DP-8] a feedback has no field for the buyer', () => {
    expect(Object.keys(AmazonFeedbackSchema.shape).sort()).toEqual([
      'channel_account_id',
      'comment',
      'comment_removed',
      'company_id',
      'id',
      'left_on',
      'order_id',
      'order_ref',
      'stars',
    ]);
  });

  it('[CS-5] only an admin switches review requests, one account at a time', () => {
    expect(updateReviewRequests).toMatchObject({ adminOnly: true, companyScoped: true });
    expect(updateReviewRequests.body.safeParse({ enabled: true, excluded_skus: [] }).success).toBe(
      true,
    );
    expect(updateReviewRequests.body.safeParse({ enabled: true }).success).toBe(false);
  });
});
