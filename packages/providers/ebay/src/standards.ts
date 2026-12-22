/**
 * eBay's seller standards (HLT-2, sell/analytics/v1): getSellerStandardsProfile for the UK
 * programme, one cycle a call. eBay allows 100 of these a day for the whole app (EBAY-6).
 * [Verify in testing]: eBay's OpenAPI file describes the metrics with another call's fields, so
 * the names of the three rates and their parts are from its documentation.
 */
import {
  EBAY_STANDARD_METRICS,
  type EbaySellerLevel,
  type EbayStandardMetric,
} from '@omnibridge/core';
import {
  defineParser,
  ProviderParserError,
  type AccessToken,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { bearer, ebayJson } from './call.ts';

export const EBAY_STANDARDS_PARSER = { name: 'seller_standards', version: 1 } as const;

export interface EbayStandardsFigure {
  /** Percent, as eBay gives it. */
  value: number | null;
  count: number | null;
  of: number | null;
  level: EbaySellerLevel | null;
  /** The first and last day eBay counted, YYYY-MM-DD. */
  from: string | null;
  to: string | null;
}

export interface EbayStandards {
  level: EbaySellerLevel;
  evaluatedAt: Date | null;
  /** The month this evaluation is for, YYYY-MM. */
  month: string | null;
  metrics: Record<EbayStandardMetric, EbayStandardsFigure>;
}

export interface EbayStandardsApi {
  /** One cycle of the UK profile; null when eBay has none for this seller yet. */
  sellerStandards(
    access: AccessToken,
    cycle: 'CURRENT' | 'PROJECTED',
  ): Promise<EbayStandards | null>;
}

const METRIC_KEYS: Readonly<Record<EbayStandardMetric, string>> = {
  transaction_defect_rate: 'DEFECTIVE_TRANSACTION_RATE',
  cases_without_resolution: 'CLAIMS_SAF_RATE',
  late_delivery_rate: 'SHIPPING_MISS_RATE',
};

const Level = z
  .enum(['TOP_RATED', 'ABOVE_STANDARD', 'BELOW_STANDARD'])
  .transform((v) => v.toLowerCase() as EbaySellerLevel);
const Num = z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform(Number);
const Count = Num.pipe(z.number().int().min(0)).nullish();
const Percent = Num.pipe(z.number().min(0).max(100));
const At = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const Day = At.transform((d) => d.toISOString().slice(0, 10)).nullish();

const Metric = z.object({
  metricKey: z.string().max(100).nullish(),
  level: Level.nullish(),
  value: z
    .union([
      Percent.transform((value) => ({ value, numerator: null, denominator: null })),
      z.object({ value: Percent.nullish(), numerator: Count, denominator: Count }),
    ])
    .nullish(),
  lookbackStartDate: Day,
  lookbackEndDate: Day,
});

const StandardsV1 = defineParser(
  'ebay',
  EBAY_STANDARDS_PARSER.name,
  EBAY_STANDARDS_PARSER.version,
  z.object({
    standardsLevel: Level,
    cycle: z.object({
      evaluationDate: At.nullish(),
      evaluationMonth: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .nullish(),
    }),
    // Only the three rates are read, so another metric's shape cannot fail them.
    metrics: z.array(z.object({ metricKey: z.string().max(100).nullish() }).loose()).nullish(),
  }),
);
const MetricV1 = defineParser('ebay', 'seller_standards_metric', 1, Metric);

export function ebayStandards(http: ProviderHttp, base: URL): EbayStandardsApi {
  return {
    async sellerStandards(access, cycle) {
      const res = await http.request('ebay', {
        url: new URL(`sell/analytics/v1/seller_standards_profile/PROGRAM_UK/${cycle}`, base),
        headers: bearer(access),
      });
      // eBay's spec: 204 or 404 when this seller has no such profile.
      if (res.status === 204 || res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      const body = StandardsV1.parse(await ebayJson(res));
      const given = body.metrics ?? [];
      const metrics = {} as Record<EbayStandardMetric, EbayStandardsFigure>;
      let known = 0;
      for (const key of EBAY_STANDARD_METRICS) {
        const raw = given.find((m) => m.metricKey === METRIC_KEYS[key]);
        const m = raw === undefined ? undefined : MetricV1.parse(raw);
        if (m !== undefined) known += 1;
        metrics[key] = {
          value: m?.value?.value ?? null,
          count: m?.value?.numerator ?? null,
          of: m?.value?.denominator ?? null,
          level: m?.level ?? null,
          from: m?.lookbackStartDate ?? null,
          to: m?.lookbackEndDate ?? null,
        };
      }
      // Metrics, and none of the three: eBay names them differently now. That is a failed read
      // (HLT-4), not an account without figures.
      if (given.length > 0 && known === 0) {
        throw new ProviderParserError(
          'ebay',
          EBAY_STANDARDS_PARSER.name,
          EBAY_STANDARDS_PARSER.version,
          'metrics',
        );
      }
      return {
        level: body.standardsLevel,
        evaluatedAt: body.cycle.evaluationDate ?? null,
        month: body.cycle.evaluationMonth ?? null,
        metrics,
      };
    },
  };
}
