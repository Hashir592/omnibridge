/* ADS-4: asking for a daily report and how far it is. The file itself is read in report-file.ts. */
import {
  AuthFailed,
  defineParser,
  ProviderParserError,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
  type AccessToken,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { readAdsJson, type AdsClient } from './client.ts';
import {
  ENUM_FORMAT,
  FAILURE_TOO_LARGE,
  NEEDED_FIELDS,
  NO_PERMISSION,
  PATHS,
  REPORT_CODES,
  REPORT_FIELDS,
  REPORT_FORMAT,
  REPORT_STATUSES,
} from './names.ts';
import { ADS_REPORT_REFUSALS, type AdsDataset, type AdsReportState } from './types.ts';
import { AmazonId } from './values.ts';

/** The report or its file is too large: ask again for fewer days. */
export const ADS_TOO_LARGE = 'ads_too_large';
/** Amazon refused the one report inside a 207, for a reason with no meaning of its own here. */
const REFUSED = 'ads_refused';

const Failure = z.object({
  code: z.union([z.string(), z.number()]).nullish(),
  message: z.string().nullish(),
});

/** The 207 of create and retrieve: both lists hold at most one item; `null` is an empty list. */
const AnswerV1 = defineParser(
  'amazon_ads',
  'report_answer',
  1,
  z.object({
    success: z.array(z.object({ report: z.unknown() })).nullish(),
    error: z.array(z.object({ errors: z.array(Failure).nullish() })).nullish(),
  }),
);

const CreatedV1 = defineParser('amazon_ads', 'report_created', 1, z.object({ reportId: AmazonId }));

const ReportV1 = defineParser(
  'amazon_ads',
  'report',
  1,
  z.object({
    status: z.enum(REPORT_STATUSES),
    failureCode: z.string().nullish(),
    completedReportParts: z
      .array(z.object({ url: z.url(), sizeInBytes: z.number().nonnegative().nullish() }))
      .nullish(),
    warnings: z
      .array(z.object({ field: z.string(), warningCodes: z.array(z.string()).nullish() }))
      .nullish(),
  }),
);

type Asking = 'create' | 'state';

/** The codes of Amazon's errors: its own field, and the numbers it lists in the message. */
function codesOf(failures: readonly z.output<typeof Failure>[]): ReadonlySet<string> {
  return new Set(
    failures.flatMap((f) => [
      ...(f.code === null || f.code === undefined ? [] : [String(f.code)]),
      ...(f.message?.match(/\b[45]\d{5}\b/g) ?? []),
    ]),
  );
}

/** What Amazon's codes mean here. Only our own words go into the error, never Amazon's. */
function refusal(codes: ReadonlySet<string>, asking: Asking, otherwise: string): Error {
  const has = (known: readonly string[]) => known.some((code) => codes.has(code));
  const rejected = (code: string) => new ProviderRejected('amazon_ads', code);
  if (has(REPORT_CODES.noAccess)) return rejected(ADS_REPORT_REFUSALS.noAccess);
  if (has(REPORT_CODES.tooFarBack)) return rejected(ADS_REPORT_REFUSALS.tooFarBack);
  if (asking === 'state' && has(REPORT_CODES.unknownReport)) {
    return rejected(ADS_REPORT_REFUSALS.unknownReport);
  }
  if (has(REPORT_CODES.tooLarge)) return rejected(ADS_TOO_LARGE);
  if (has(REPORT_CODES.rateLimited)) return new RateLimited('amazon_ads');
  if (has(REPORT_CODES.signIn)) return new AuthFailed('amazon_ads', false);
  if (has(REPORT_CODES.internal)) return new ProviderUnavailable('amazon_ads');
  return rejected(otherwise);
}

async function failuresIn(res: Response): Promise<z.output<typeof Failure>[]> {
  try {
    return [Failure.parse(await res.json())];
  } catch {
    // No readable reason: the HTTP status alone decides.
    return [];
  }
}

/** The report in an answer, or the refusal it stands for: by HTTP status, then by both lists. */
async function readReport(res: Response, asking: Asking): Promise<unknown> {
  // A 403 is about this advertiser account. As AuthFailed it would end a sign-in that still works.
  if (res.status === 403 || res.status === 413 || (res.status === 404 && asking === 'state')) {
    await res.body?.cancel();
    const code = {
      403: ADS_REPORT_REFUSALS.noAccess,
      404: ADS_REPORT_REFUSALS.unknownReport,
      413: ADS_TOO_LARGE,
    }[res.status];
    throw new ProviderRejected('amazon_ads', code);
  }
  if (res.status === 400) throw refusal(codesOf(await failuresIn(res)), asking, 'http_400');
  const { success, error } = AnswerV1.parse(await readAdsJson(res));
  const [done] = success ?? [];
  if (done !== undefined) return done.report;
  if (error === null || error === undefined || error.length === 0) {
    throw new ProviderParserError('amazon_ads', AnswerV1.name, AnswerV1.version, 'success');
  }
  throw refusal(codesOf(error.flatMap((e) => e.errors ?? [])), asking, REFUSED);
}

export async function askForReport(
  call: AdsClient,
  token: AccessToken,
  input: {
    readonly advertiserAccountId: string;
    readonly dataset: AdsDataset;
    readonly from: string;
    readonly to: string;
  },
): Promise<string> {
  const res = await call(token, {
    family: 'reports',
    path: PATHS.createReport,
    body: {
      accessRequestedAccounts: [{ advertiserAccountId: input.advertiserAccountId }],
      reports: [
        {
          format: REPORT_FORMAT,
          formatOptions: { enumValueFormat: ENUM_FORMAT },
          periods: [{ datePeriod: { startDate: input.from, endDate: input.to } }],
          query: { fields: REPORT_FIELDS[input.dataset] },
        },
      ],
    },
  });
  return CreatedV1.parse(await readReport(res, 'create')).reportId;
}

export async function readReportState(
  call: AdsClient,
  token: AccessToken,
  reportId: string,
): Promise<AdsReportState> {
  const res = await call(token, {
    family: 'reports',
    path: PATHS.retrieveReport,
    body: { reportIds: [reportId] },
  });
  const report = ReportV1.parse(await readReport(res, 'state'));
  if (report.status === 'FAILED') {
    return {
      state: 'failed',
      why: report.failureCode === FAILURE_TOO_LARGE ? 'too_large' : 'retry',
    };
  }
  if (report.status !== 'COMPLETED') return { state: 'waiting' };
  const blanked = report.warnings?.some(
    (w) => NEEDED_FIELDS.has(w.field) && w.warningCodes?.includes(NO_PERMISSION),
  );
  if (blanked === true) throw new ProviderRejected('amazon_ads', ADS_REPORT_REFUSALS.blanked);
  return {
    state: 'ready',
    parts: (report.completedReportParts ?? []).map((p) => ({
      url: p.url,
      bytes: p.sizeInBytes ?? null,
    })),
  };
}
