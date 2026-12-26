/** Shared pieces of the Advertising screens (T-0333). */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Clock3, Info, TriangleAlert } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { SignalLabel, StatusLabel } from '../../kit/Badge.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
import { counted } from '../sales-profit-rules.ts';
import { adsApi, type AdsFreshness, type AdsProfile, type AdsState } from './api.ts';
import { freshnessNotes, freshnessText, STATE, type AdsSearch } from './rules.ts';

const route = getRouteApi('/advertising');

/** The address of the screen, and a way to change it. A change of what is shown goes to page 1. */
export function useAdsSearch() {
  const search: AdsSearch = route.useSearch();
  const navigate = useNavigate({ from: '/advertising' });
  const set = useCallback(
    (patch: { [K in keyof AdsSearch]?: AdsSearch[K] | undefined }, push = false) =>
      void navigate({
        search: (prev: AdsSearch) => ({ ...prev, page: undefined, ...patch }) as AdsSearch,
        replace: !push,
      }),
    [navigate],
  );
  return { search, set };
}

/** The Ads profiles of the chosen company; several screens ask who may edit. */
export function useProfiles() {
  const { session, persona, companyId } = useAppState();
  const company = companyId === 'all' ? undefined : companyId;
  return useQuery({
    queryKey: ['ads', 'profiles', persona, company],
    queryFn: () => adsApi.profiles(company),
    enabled: !!session,
    placeholderData: keepPreviousData,
  });
}
export const canEdit = (profiles: AdsProfile[] | undefined, id: string): boolean =>
  profiles?.some((p) => p.id === id && p.can_edit) ?? false;

/** Rows with an edit that is not done yet are read again until it is. */
export const whileWaiting = (rows: Array<{ waiting_changes: number }> | undefined) =>
  rows?.some((r) => r.waiting_changes > 0) ? 2_500 : false;

export function Failed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <ErrorState
      title={`${what} could not load`}
      body="The server did not answer. Try again in a few minutes."
      action={{ label: 'Try again', onClick: retry }}
    />
  );
}

/** ADS-4, AD-5: when the figures were read, how far they go, and what can still change. */
export function Freshness({
  f,
  range,
  className,
}: {
  f: AdsFreshness;
  range?: { from: string; to: string };
  className?: string;
}) {
  return (
    <ul
      aria-label="How fresh the figures are"
      className={cn('flex flex-wrap gap-x-5 gap-y-1.5 text-13 text-ink-muted', className)}
    >
      <li className="num flex items-center gap-1.5">
        <Clock3 className="size-4 shrink-0" aria-hidden />
        {freshnessText(f)}
      </li>
      {freshnessNotes(f, range).map((n) => (
        <li key={n.text} className="num flex items-center gap-1.5">
          {n.tone === 'warning' ? (
            <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
          ) : (
            <Info className="size-4 shrink-0" aria-hidden />
          )}
          <span className={cn(n.tone === 'warning' && 'text-ink')}>{n.text}</span>
        </li>
      ))}
    </ul>
  );
}

export const Provisional = () => (
  <SignalLabel signal="Provisional" title="Amazon still corrects the figures of the last days" />
);

/** Amazon's Ads licence: say how a figure is worked out. */
export function HowWorkedOut({ children }: { children?: ReactNode }) {
  return (
    <p className="text-xs text-ink-muted">
      {children ??
        'ACOS is spend divided by sales; ROAS is sales divided by spend. Sales are the ones Amazon credits to a click, on the day of the click. Money is without VAT, from Amazon’s advert reports.'}
    </p>
  );
}

const TONE = { enabled: 'success', paused: 'neutral', archived: 'neutral' } as const;
export const StateLabel = ({ state }: { state: AdsState }) => (
  <StatusLabel tone={TONE[state]}>{STATE[state]}</StatusLabel>
);

/** What became of the last edits of a row (AD-2). */
export function EditMark({
  row,
  onWhy,
}: {
  row: { waiting_changes: number; last_change_failed: boolean };
  onWhy: () => void;
}) {
  if (row.waiting_changes > 0)
    return (
      <span className="inline-flex items-center gap-1 text-xs text-ink-muted" role="status">
        <Clock3 className="size-3.5 shrink-0" aria-hidden />
        {counted(row.waiting_changes, 'change waiting', 'changes waiting')}
      </span>
    );
  if (!row.last_change_failed) return null;
  return (
    <button
      type="button"
      onClick={onWhy}
      className="inline-flex items-start gap-1 text-left text-xs font-medium text-danger hover:underline"
    >
      <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
      Last change not done: see why
    </button>
  );
}
