import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { londonDate } from '@omnibridge/core';
import { advertiserAccounts, dig, isRaw, refuse, type AdsCaller, type Raw } from './ads-account.ts';
import {
  ADS_CAMPAIGN_NAMES,
  ADS_CAMPAIGNS,
  ADS_REPORT_DATASETS,
  adsReportRows,
  type AdsReportDataset,
  type AdsReportLine,
} from './ads-data.ts';
import type { MockApp, ScenarioStore } from './scenarios.ts';

/*
 * POST adsApi/v1/{create,retrieve,delete}/reports and the report files (ADS-4). One report runs at
 * a time over all accounts, as Amazon counts per client ID; a second one answers 429 (Amazon may
 * also queue it). Where Amazon's documents are silent: deleting a running report frees its place;
 * an account ID that is not listed is 400026; 404001 comes as HTTP 404. The mock serves the four
 * daily lists of adsReportRows; fields of two lists together answer 400004.
 */

const DATASET_FIELDS: Readonly<Record<AdsReportDataset, ReadonlySet<string>>> = {
  campaigns: fieldsOf('campaigns'),
  targets: fieldsOf('targets'),
  search_terms: fieldsOf('search_terms'),
  products: fieldsOf('products'),
};
function fieldsOf(dataset: AdsReportDataset): ReadonlySet<string> {
  // Every campaign has a click on one of two days in a row, so each list has a line.
  const rows = adsReportRows(dataset, '2026-11-02', '2026-11-03');
  return new Set(['campaign.name', ...rows.flatMap((r) => Object.keys(r))]);
}
const KNOWN = new Set(ADS_REPORT_DATASETS.flatMap((d) => [...DATASET_FIELDS[d]]));
/** What tells the lines of a list apart. The mock does not add lines up, so it must be asked. */
const LINE_KEY: Readonly<Record<AdsReportDataset, readonly string[]>> = {
  campaigns: ['campaign.id'],
  targets: ['campaign.id', 'adGroupTarget.id'],
  search_terms: ['campaign.id', 'adGroupTarget.id', 'searchTerm.value'],
  products: ['campaign.id', 'advertisedProductSku.value'],
};
/** A field that is refused without another. */
const NEEDS: readonly (readonly [string, string])[] = [
  ['metric.totalCost', 'budgetCurrency.value'],
  ['metric.sales', 'budgetCurrency.value'],
  ['advertisedProduct.id', 'advertisedProductMarketplace.value'],
];
const NOT_A_LEVEL = new Set(['date.value', 'budgetCurrency.value']);
const FORMATS = ['GZIP_JSON', 'PARTITIONED_GZIP_JSON'];
const MAX_DAYS = 120;
const TOO_LARGE_DAYS = 30;
const DEFAULT_POLLS = 2;

const isDay = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const at = new Date(v);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(v);
};
/** The first day Amazon still has: 24 months back. */
function oldestDay(today: string): string {
  const at = new Date(today);
  at.setUTCMonth(at.getUTCMonth() - 24);
  return at.toISOString().slice(0, 10);
}
const daysOf = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

interface Wanted {
  readonly format: string;
  readonly from: string;
  readonly to: string;
  readonly fields: readonly string[];
  readonly dataset: AdsReportDataset;
  /** Null: every campaign. */
  readonly campaignIds: readonly unknown[] | null;
}

/** The errors of a list of fields, each with Amazon's code. */
function fieldErrors(fields: readonly string[]): string[] {
  const errors: string[] = [];
  const unknown = fields.filter((f) => !KNOWN.has(f));
  errors.push(...unknown.map((f) => `400005: field ${f} is unknown`));
  if (new Set(fields).size !== fields.length) errors.push('400011: a field is there twice');
  for (const [field, needed] of NEEDS) {
    if (fields.includes(field) && !fields.includes(needed)) {
      errors.push(`400006: field ${field} cannot be used without ${needed}`);
    }
  }
  const known = fields.filter((f) => KNOWN.has(f));
  const metric = (f: string) => f.startsWith('metric.');
  if (!known.some(metric)) errors.push('400014: no metric');
  if (!known.some((f) => !metric(f) && !NOT_A_LEVEL.has(f))) errors.push('400015: no level');
  if (!known.includes('date.value')) errors.push('400016: no time dimension');
  return errors;
}

/** What a create asks for, or Amazon's error messages. */
function read(report: unknown, today: string): Wanted | string[] {
  const errors: string[] = [];
  const format = dig(report, 'format');
  if (typeof format !== 'string' || !FORMATS.includes(format)) {
    // Amazon has CSV formats too; we never ask for one.
    errors.push('400017: format is not supported');
  }
  const enums = dig(report, 'formatOptions', 'enumValueFormat');
  if (enums !== undefined && enums !== 'CANONICAL_NAME') {
    errors.push('400001: the mock writes CANONICAL_NAME only');
  }
  const periods = dig(report, 'periods');
  const from = dig(periods, '0', 'datePeriod', 'startDate');
  const to = dig(periods, '0', 'datePeriod', 'endDate');
  if (!Array.isArray(periods) || periods.length !== 1 || !isDay(from) || !isDay(to)) {
    return [...errors, '400001: one period of two days written YYYY-MM-DD'];
  }
  if (from > to) errors.push('400007: the start is after the end');
  if (to > today) errors.push('400009: the period is in the future');
  if (daysOf(from, to) > MAX_DAYS) errors.push(`400001: more than ${String(MAX_DAYS)} days`);
  if (from < oldestDay(today)) errors.push('400025: too far back for date.value');

  const fields = dig(report, 'query', 'fields');
  if (!Array.isArray(fields) || !fields.every((f): f is string => typeof f === 'string')) {
    return [...errors, '400001: query.fields'];
  }
  errors.push(...fieldErrors(fields));
  const dataset = ADS_REPORT_DATASETS.find((d) => fields.every((f) => DATASET_FIELDS[d].has(f)));
  if (dataset === undefined && fields.every((f) => KNOWN.has(f))) {
    errors.push('400004: these fields cannot be used together');
  }
  if (dataset !== undefined && !LINE_KEY[dataset].every((f) => fields.includes(f))) {
    errors.push(`400001: the mock needs ${LINE_KEY[dataset].join(' and ')} here`);
  }

  const filter = dig(report, 'query', 'filter');
  const values = dig(filter, 'on', 'values');
  if (
    filter !== undefined &&
    (dig(filter, 'on', 'field') !== 'campaign.id' ||
      !['IN', 'EQUALS'].includes(String(dig(filter, 'on', 'comparisonOperator'))) ||
      dig(filter, 'on', 'not') !== false ||
      !Array.isArray(values))
  ) {
    errors.push('400020: the mock filters on campaign.id only');
  }
  if (errors.length > 0 || dataset === undefined) return errors;
  return {
    format: String(format),
    from,
    to,
    fields,
    dataset,
    campaignIds: Array.isArray(values) ? values : null,
  };
}

interface Report {
  readonly id: string;
  readonly account: string;
  readonly wanted: Wanted;
  readonly created: string;
  /** Decided when it was asked for: 001 or 002, or null when it will be ready. */
  readonly failure: '001' | '002' | null;
  asked: number;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  updated: string;
  blanked: boolean;
  parts: Buffer[];
}

/** The files: one list, or for a partitioned format two parts with one object on each line. */
function files(report: Report, changedFormat: boolean): Buffer[] {
  const { wanted, blanked } = report;
  const names = new Map<unknown, string>(
    ADS_REPORT_CAMPAIGNS.map((key) => [ADS_CAMPAIGNS[key], ADS_CAMPAIGN_NAMES[key]]),
  );
  const rows = adsReportRows(wanted.dataset, wanted.from, wanted.to)
    .filter((r) => wanted.campaignIds?.includes(r['campaign.id']) ?? true)
    .map((r) => {
      const all: AdsReportLine = { ...r, 'campaign.name': names.get(r['campaign.id']) ?? null };
      if (blanked) all['metric.sales'] = null;
      return Object.fromEntries(wanted.fields.map((f) => [f, all[f] ?? null]));
    });
  if (changedFormat) {
    // Another way to write the day, and nested instead of flat.
    return [gzipSync(JSON.stringify([{ date: { value: '11/5/2026' }, campaign: { id: 1 } }]))];
  }
  if (wanted.format === 'GZIP_JSON') return [gzipSync(JSON.stringify(rows))];
  const half = Math.ceil(rows.length / 2);
  return [rows.slice(0, half), rows.slice(half)].map((some) =>
    gzipSync(some.map((r) => `${JSON.stringify(r)}\n`).join('')),
  );
}
const ADS_REPORT_CAMPAIGNS = Object.keys(ADS_CAMPAIGNS) as (keyof typeof ADS_CAMPAIGNS)[];

export function adsReportRoutes(app: MockApp, scenarios: ScenarioStore, caller: AdsCaller): void {
  const reports = new Map<string, Report>();
  let polls = DEFAULT_POLLS;
  let counts = { created: 0, maxRunning: 0, refusedBusy: 0 };
  const running = () =>
    [...reports.values()].filter((r) => r.status === 'PENDING' || r.status === 'PROCESSING').length;

  const answer = (report: Report, host: string): Raw => ({
    error: null,
    success: [
      {
        index: 0,
        report: {
          reportId: report.id,
          status: report.status,
          format: report.wanted.format,
          creationDateTime: report.created,
          lastUpdatedDateTime: report.updated,
          periods: [{ datePeriod: { startDate: report.wanted.from, endDate: report.wanted.to } }],
          query: { fields: report.wanted.fields },
          ...(report.status === 'FAILED'
            ? { failureCode: report.failure, failureReason: 'Mock: the report failed' }
            : {}),
          ...(report.status === 'COMPLETED'
            ? {
                completedDateTime: report.updated,
                completedReportParts: report.parts.map((file, part) => ({
                  sizeInBytes: file.length,
                  url: `http://${host}/amazon_ads/_reports/${report.id}/${String(part)}`,
                  urlExpirationDateTime: new Date(Date.now() + 120_000).toISOString(),
                })),
                warnings: report.blanked
                  ? [{ field: 'metric.sales', warningCodes: ['NO_PERMISSION'] }]
                  : null,
              }
            : {}),
        },
      },
    ],
  });

  app.post<{ Body: unknown }>('/amazon_ads/adsApi/v1/create/reports', (request, reply) => {
    const account = caller(request, reply, 'v1');
    if (account === undefined) return reply;
    if (scenarios.on('amazon_ads', account, 'ads_no_reports')) {
      return refuse(reply, 403, 'FORBIDDEN', 'No right to reports of this account');
    }
    const asked = dig(request.body, 'reports');
    const accounts = dig(request.body, 'accessRequestedAccounts');
    if (!Array.isArray(asked) || asked.length !== 1 || !Array.isArray(accounts)) {
      return refuse(reply, 400, '400001', '400001: one report and its accounts');
    }
    const wanted = read(asked[0], londonDate(new Date()));
    const errors = Array.isArray(wanted) ? [...wanted] : [];
    const listed: unknown[] = advertiserAccounts(scenarios, account, true).map(
      (a) => a.advertiserAccountId,
    );
    if (accounts.length > 5) errors.push('400019: too many accounts');
    if (
      accounts.length === 0 ||
      !accounts.every((a: unknown) => isRaw(a) && listed.includes(a['advertiserAccountId']))
    ) {
      errors.push('400026: an account is not authorised or not linked');
    }
    if (Array.isArray(wanted) || errors.length > 0) {
      const code = errors.length === 1 ? (errors[0] ?? '').slice(0, 6) : '400100';
      return refuse(reply, 400, code, errors.join(', '));
    }
    if (running() > 0) {
      counts.refusedBusy += 1;
      // Without retry-after: the v1 documents do not promise it, and seconds would not help.
      return refuse(reply, 429, 'TOO_MANY_REQUESTS', 'Another report is running');
    }
    const tooLarge =
      daysOf(wanted.from, wanted.to) > TOO_LARGE_DAYS &&
      scenarios.on('amazon_ads', account, 'ads_report_too_large');
    const now = new Date().toISOString();
    const report: Report = {
      id: randomUUID(),
      account,
      wanted,
      created: now,
      updated: now,
      failure: tooLarge
        ? '002'
        : scenarios.take('amazon_ads', account, 'ads_report_failed')
          ? '001'
          : null,
      asked: 0,
      status: 'PENDING',
      blanked: false,
      parts: [],
    };
    reports.set(report.id, report);
    counts.created += 1;
    counts.maxRunning = Math.max(counts.maxRunning, running());
    return reply.code(207).send(answer(report, request.headers.host ?? '127.0.0.1'));
  });

  for (const operation of ['retrieve', 'delete'] as const) {
    app.post<{ Body: unknown }>(`/amazon_ads/adsApi/v1/${operation}/reports`, (request, reply) => {
      const account = caller(request, reply, 'v1');
      if (account === undefined) return reply;
      const ids = dig(request.body, 'reportIds');
      if (!Array.isArray(ids) || ids.length !== 1) {
        return refuse(reply, 400, '400001', '400001: exactly one report ID');
      }
      const report = reports.get(String(ids[0]));
      if (report?.account !== account) {
        return refuse(reply, 404, '404001', '404001: the report was not found');
      }
      if (operation === 'delete') {
        reports.delete(report.id);
      } else if (report.status === 'PENDING' || report.status === 'PROCESSING') {
        report.asked += 1;
        report.updated = new Date().toISOString();
        if (report.asked <= polls) {
          report.status = report.asked === 1 ? 'PENDING' : 'PROCESSING';
        } else if (report.failure !== null) {
          report.status = 'FAILED';
        } else {
          report.status = 'COMPLETED';
          report.blanked =
            report.wanted.fields.includes('metric.sales') &&
            scenarios.on('amazon_ads', account, 'ads_report_blanked');
          report.parts = files(
            report,
            scenarios.on('amazon_ads', account, 'ads_report_changed_format'),
          );
        }
      }
      return reply.code(207).send(answer(report, request.headers.host ?? '127.0.0.1'));
    });
  }

  // The file is at another host with a signed link: Amazon's token must never go there.
  app.get<{ Params: { id: string; part: string } }>(
    '/amazon_ads/_reports/:id/:part',
    (request, reply) => {
      if (request.headers.authorization !== undefined) {
        return reply.code(400).send('Only one auth mechanism allowed');
      }
      const file = reports.get(request.params.id)?.parts[Number(request.params.part)];
      if (file === undefined) return reply.code(404).send('Not found');
      return reply.header('content-type', 'application/octet-stream').send(file);
    },
  );

  // For tests: how many reports were made, and that they never ran side by side.
  app.get('/_mock/ads/reports', () => counts);
  app.post<{ Body: { polls?: number } }>('/_mock/ads/reports', (request, reply) => {
    const wanted = request.body.polls;
    if (wanted === undefined || !Number.isInteger(wanted) || wanted < 0) {
      return reply.code(400).send({ error: 'polls: a whole number from 0' });
    }
    polls = wanted;
    return reply.code(204).send();
  });
  /** Everything as at the start: the counts, the reports and the number of polls. */
  app.delete('/_mock/ads/reports', (_request, reply) => {
    reports.clear();
    polls = DEFAULT_POLLS;
    counts = { created: 0, maxRunning: 0, refusedBusy: 0 };
    return reply.code(204).send();
  });
}
