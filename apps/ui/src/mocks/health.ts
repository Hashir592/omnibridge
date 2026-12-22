/**
 * eBay account health for the client preview (T-0305). PROPOSED SHAPE (mock only), HLT-2.
 * Amazon's figures are on their real routes (mocks/amazonHealthApi.ts), so no answer holds both
 * (HLT-3). Only permitted companies' accounts are returned.
 */
import { channelAccounts } from './data.ts';
import { HOUR, ago } from './random.ts';

export type Band = 'good' | 'at_risk' | 'critical';

export interface EbayMetric {
  key: string;
  label: string;
  current: string;
  projected: string;
  threshold: string;
  currentBand: Band;
  projectedBand: Band;
}

export interface EbayHealth {
  channelAccountId: string;
  sellerLevel: { current: string; projected: string };
  evaluation: { next: string; window: string };
  metrics: EbayMetric[];
  updatedAt: string;
}

const EBAY: Record<string, EbayHealth> = {
  ca_2: {
    channelAccountId: 'ca_2',
    sellerLevel: { current: 'Top Rated', projected: 'Top Rated' },
    evaluation: {
      next: '2026-11-20T12:00:00Z',
      window: 'Last 12 months (under 400 sales: 3 months)',
    },
    updatedAt: ago(2 * HOUR),
    metrics: [
      e(
        'tdr',
        'Transaction defect rate',
        '0.21%',
        '0.24%',
        'Top Rated: 0.5% or less',
        'good',
        'good',
      ),
      e(
        'cases',
        'Cases closed without seller resolution',
        '0',
        '1',
        'Top Rated: 0.3% (max 2)',
        'good',
        'good',
      ),
      e('late', 'Late delivery rate', '2.4%', '2.9%', 'Top Rated: 3% or less', 'good', 'at_risk'),
    ],
  },
  ca_5: {
    channelAccountId: 'ca_5',
    sellerLevel: { current: 'Above standard', projected: 'Above standard' },
    evaluation: { next: '2026-11-20T12:00:00Z', window: 'Last 3 months' },
    updatedAt: ago(26 * HOUR),
    metrics: [
      e(
        'tdr',
        'Transaction defect rate',
        '0.9%',
        '1.1%',
        'Above standard: 2% or less',
        'good',
        'good',
      ),
      e(
        'cases',
        'Cases closed without seller resolution',
        '1',
        '1',
        'Above standard: 0.3% (max 2)',
        'at_risk',
        'at_risk',
      ),
      e(
        'late',
        'Late delivery rate',
        '5.1%',
        '4.6%',
        'Top Rated: 3% or less',
        'at_risk',
        'at_risk',
      ),
    ],
  },
};

function e(
  key: string,
  label: string,
  current: string,
  projected: string,
  threshold: string,
  currentBand: Band,
  projectedBand: Band,
): EbayMetric {
  return { key, label, current, projected, threshold, currentBand, projectedBand };
}

const permitted = (allowed: Set<string>, company: string | null) =>
  channelAccounts.filter(
    (a) => allowed.has(a.companyId) && (!company || company === 'all' || a.companyId === company),
  );

export function ebayHealth(allowed: Set<string>, company: string | null): EbayHealth[] {
  return permitted(allowed, company).flatMap((a) => {
    const h = EBAY[a.id];
    return h ? [h] : [];
  });
}
