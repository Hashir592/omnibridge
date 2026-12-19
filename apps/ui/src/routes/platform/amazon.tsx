import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { platformApi, type AmazonApp } from '../../auth/api.ts';
import { Card, DetailRow } from '../../components/Card.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDate, formatInt } from '../../lib/format.ts';
import { CONSOLE, ConsoleFailure, Loading } from './parts.tsx';

type Slot = AmazonApp['lwa_secret']['current'];

/**
 * The Amazon app as the console sees it (T-0324; AMZ-2, AMZ-10): sellers authorised against
 * Amazon's cap, and the LWA secret's dates. Counts and dates only (PLAT-3). Setting and promoting
 * the secret stay in the App secrets table below.
 */
export function AmazonAppSection({ now = new Date() }: { now?: Date }) {
  const app = useQuery({ queryKey: [CONSOLE, 'amazon-app'], queryFn: platformApi.amazonApp });
  return (
    <Card title="Amazon app">
      {app.isError ? (
        <ConsoleFailure error={app.error} retry={() => void app.refetch()} />
      ) : app.isPending ? (
        <Loading />
      ) : (
        <AmazonAppBody app={app.data} now={now} />
      )}
    </Card>
  );
}

export function AmazonAppBody({ app, now }: { app: AmazonApp; now: Date }) {
  const { used, limit, warn_at } = app.authorisations;
  const warn = used >= warn_at;
  return (
    <div className="px-5 py-3">
      <dl>
        <DetailRow label="Sellers authorised">
          <span className={cn('num', warn && 'font-medium text-danger')}>
            {formatInt(used)} of {formatInt(limit)}
          </span>
        </DetailRow>
        <DetailRow label="Client secret, current">
          <SlotDates slot={app.lwa_secret.current} now={now} />
        </DetailRow>
        <DetailRow label="Client secret, next">
          <SlotDates slot={app.lwa_secret.next} now={now} />
        </DetailRow>
      </dl>
      {warn && (
        <p className="mt-2 flex items-start gap-1.5 text-13 text-danger" role="status">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {used >= limit
            ? 'Every authorisation is used: Connect Amazon now refuses new sellers.'
            : `${formatInt(limit - used)} authorisation${limit - used === 1 ? '' : 's'} left before Connect Amazon refuses new sellers.`}
        </p>
      )}
    </div>
  );
}

/** Set and expiry dates, and the next reminder still to come (days 150, 165, 173). */
function SlotDates({ slot, now }: { slot: Slot; now: Date }) {
  if (!slot) return <span className="text-ink-muted">Empty</span>;
  const next = slot.reminders_at.find((r) => Date.parse(r) > now.getTime());
  const expired = Date.parse(slot.expires_at) <= now.getTime();
  return (
    <span className="num flex flex-col items-end">
      <span>
        Set {formatDate(slot.set_at)}, expires{' '}
        <span className={cn(expired && 'font-medium text-danger')}>
          {formatDate(slot.expires_at)}
        </span>
      </span>
      <span className="text-xs text-ink-muted">
        {expired ? 'Expired' : next ? `Next reminder ${formatDate(next)}` : 'All reminders sent'}
      </span>
    </span>
  );
}
