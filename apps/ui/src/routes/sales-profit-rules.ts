/** What the Sales & Profit address holds, what it asks for, and how days and margins are shown. */
import type { Channel } from '../app/types.ts';
import type { PageSize } from '../lib/paging.ts';
import type { ProfitBreakdownBy, ProfitPoint, ProfitQuery } from './sales-profit-api.ts';

export interface SalesProfitSearch {
  /** Left out: the last 30 days. */
  period?: Exclude<ProfitQuery['period'], 'last_30_days'> | undefined;
  /** Both, with the custom period only. */
  from?: string | undefined;
  to?: string | undefined;
  /** Left out: the period before. */
  compare?: 'last_year' | undefined;
  /** Left out: by company. */
  by?: Exclude<ProfitBreakdownBy, 'company'> | undefined;
  page?: number | undefined;
  size?: PageSize | undefined;
}

/** The longest custom range the server answers, both days included. */
export const RANGE_MAX_DAYS = 731;

const PERIODS = [
  'today',
  'yesterday',
  'last_7_days',
  'this_month',
  'last_month',
  'this_quarter',
] as const;
const BY = ['channel_account', 'sku', 'cluster'] as const;

const isDay = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().startsWith(v);
};

/** Reads the address; what makes no sense is left out, so a wrong link still opens the screen. */
export function salesProfitSearch(s: Record<string, unknown>): SalesProfitSearch {
  const out: SalesProfitSearch = {};
  const period = PERIODS.find((p) => p === s.period);
  if (period) out.period = period;
  else if (s.period === 'custom' && isDay(s.from) && isDay(s.to))
    Object.assign(out, { period: 'custom', from: s.from, to: s.to });
  if (s.compare === 'last_year') out.compare = 'last_year';
  const by = BY.find((b) => b === s.by);
  if (by) out.by = by;
  const page = Number(s.page);
  if (Number.isInteger(page) && page > 1) out.page = page;
  const size = Number(s.size);
  if (size === 20 || size === 100) out.size = size;
  return out;
}

/** What to ask for. No company: the user's permitted companies (TEN-5). */
export function profitQuery(s: SalesProfitSearch, companyId: string | undefined): ProfitQuery {
  return {
    ...(companyId === undefined ? {} : { company_id: companyId }),
    period: s.period ?? 'last_30_days',
    ...(s.period === 'custom' && s.from !== undefined && s.to !== undefined
      ? { from: s.from, to: s.to }
      : {}),
    compare: s.compare ?? 'previous',
  };
}

/** Why a custom range cannot be asked for, in words; null when it can. */
export function periodProblem(s: SalesProfitSearch): string | null {
  if (s.period !== 'custom' || s.from === undefined || s.to === undefined) return null;
  if (s.to < s.from) return 'The last day is before the first.';
  const days = (Date.parse(s.to) - Date.parse(s.from)) / 86_400_000 + 1;
  return days > RANGE_MAX_DAYS
    ? `Choose at most ${String(RANGE_MAX_DAYS)} days, which is two years.`
    : null;
}

export interface ChartRow {
  at: number;
  current: ProfitPoint | undefined;
  before: ProfitPoint | undefined;
}

/** The two ranges side by side by position: one of two months can be longer than the other. */
export function chartRows(series: ProfitPoint[], before: ProfitPoint[]): ChartRow[] {
  return Array.from({ length: Math.max(series.length, before.length) }, (_, at) => ({
    at,
    current: series[at],
    before: before[at],
  }));
}

/** 2829 basis points → "28.3%"; nothing sold → a dash. */
export const percent = (bp: number | null): string =>
  bp === null ? '-' : `${(bp / 100).toFixed(1)}%`;

/** "1 order has", "2 orders have". */
export const counted = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;

export const isChannel = (provider: string): provider is Channel =>
  provider === 'amazon' || provider === 'ebay' || provider === 'website';

export interface ClusterForm {
  name: string;
  accountIds: string[];
}
/** The most accounts one cluster holds, as the server says. */
const CLUSTER_MAX_ACCOUNTS = 100;

/** What is still missing in a cluster, per field; nothing when it can be sent (PRF-3). */
export function clusterProblems(f: ClusterForm): Partial<Record<keyof ClusterForm, string>> {
  return {
    ...(f.name.trim() === '' ? { name: 'Give the cluster a name' } : {}),
    ...(f.accountIds.length === 0
      ? { accountIds: 'Choose at least one channel account' }
      : f.accountIds.length > CLUSTER_MAX_ACCOUNTS
        ? { accountIds: `Choose at most ${String(CLUSTER_MAX_ACCOUNTS)} channel accounts` }
        : {}),
  };
}
