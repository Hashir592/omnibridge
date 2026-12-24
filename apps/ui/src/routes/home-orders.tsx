/** Orders today by channel, with the quick view of client change C1 (HOME-1, HOME-3). */
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRight, ChevronDown, CircleAlert } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { Card } from '../components/Card.tsx';
import { ChannelMark, CompanySwatch, STATUS } from '../components/badges.tsx';
import { Button } from '../kit/Button.tsx';
import { cn } from '../lib/cn.ts';
import { formatCount, formatPence, formatTime } from '../lib/format.ts';
import { homeApi, type Home, type HomeOrder, type Provider } from './home-api.ts';
import { CHANNEL_NAME, byChannelName } from './home-rules.ts';

const linkClass = 'flex items-center gap-1 text-brand-600 hover:underline';

export function OrdersToday({ rows }: { rows: NonNullable<Home['orders_today']> }) {
  // One panel at a time; Esc closes it and gives the focus back to its button.
  const [open, setOpen] = useState<Provider | null>(null);
  const toggles = useRef(new Map<Provider, HTMLButtonElement>());
  const id = useId();
  const total = {
    total: rows.reduce((a, r) => a + r.count.total, 0),
    capped: rows.some((r) => r.count.capped),
  };
  return (
    <Card
      title="Orders today"
      aside={
        <Link to="/orders" search={{ placed: 'today' }} className={linkClass}>
          View all <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      }
    >
      <div
        className="px-5 py-4"
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || open === null) return;
          toggles.current.get(open)?.focus();
          setOpen(null);
        }}
      >
        <p className="num text-2xl leading-8 font-semibold">{formatCount(total)}</p>
        <ul className="mt-3 flex flex-col gap-1.5">
          {[...rows].sort(byChannelName).map(({ provider, count }) => {
            const expanded = open === provider;
            const panelId = `${id}-${provider}`;
            return (
              <li key={provider}>
                <div className="grid grid-cols-[18px_minmax(0,1fr)_auto_28px] items-center gap-x-2 text-13">
                  <ChannelMark channel={provider} />
                  <span className="num text-right font-medium">{formatCount(count)}</span>
                  <button
                    ref={(el) => {
                      if (el) toggles.current.set(provider, el);
                    }}
                    aria-expanded={expanded}
                    aria-controls={expanded ? panelId : undefined}
                    aria-label={`${expanded ? 'Hide' : 'Show'} today's ${CHANNEL_NAME[provider]} orders`}
                    onClick={() => {
                      setOpen(expanded ? null : provider);
                    }}
                    className="grid size-7 place-items-center rounded-ctl text-ink-muted hover:bg-hover hover:text-ink"
                  >
                    <ChevronDown
                      className={cn(
                        'size-4 transition-transform duration-150',
                        expanded && 'rotate-180',
                      )}
                      aria-hidden
                    />
                  </button>
                </div>
                {expanded && <TodayPanel id={panelId} provider={provider} />}
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
}

/** The latest 10 orders of one channel today. No buyer detail, not even masked (HOME-3). */
function TodayPanel({ id, provider }: { id: string; provider: Provider }) {
  const { persona, companyId } = useAppState();
  const name = CHANNEL_NAME[provider];
  const company = companyId === 'all' ? undefined : companyId;
  const q = useQuery({
    queryKey: ['home', 'orders-today', persona, company, provider],
    queryFn: () => homeApi.ordersToday(provider, company),
  });
  return (
    <div
      id={id}
      role="region"
      aria-label={`Today's ${name} orders`}
      className="mt-2 mb-1 rounded-ctl border border-border"
    >
      {q.data === undefined ? (
        q.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 px-3 py-3 text-13">
            <CircleAlert className="size-4 shrink-0 text-danger" aria-hidden />
            <span className="mr-auto">These orders could not load.</span>
            <Button size="sm" onClick={() => void q.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <div aria-busy className="h-24" />
        )
      ) : q.data.items.length === 0 ? (
        <p className="px-3 py-4 text-13 text-ink-muted">
          No {name} orders yet today. New orders appear here as they arrive.
        </p>
      ) : (
        <>
          <ul>
            {q.data.items.map((o) => (
              <li key={o.id} className="border-b border-divider last:border-0">
                <TodayOrder order={o} />
              </li>
            ))}
          </ul>
          <Link
            to="/orders"
            search={{ placed: 'today', provider }}
            className="flex items-center gap-1 border-t border-divider px-3 py-2 text-13 font-medium text-brand-600 hover:underline"
          >
            View all {formatCount(q.data.count)} <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        </>
      )}
    </div>
  );
}

function TodayOrder({ order: o }: { order: HomeOrder }) {
  const { company } = useAppState();
  const c = company(o.company_id);
  const { label, icon: Icon } = STATUS[o.status];
  return (
    <Link
      to="/orders/$orderId"
      params={{ orderId: o.id }}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-1.5 text-13 hover:bg-hover"
    >
      <span className="min-w-0">
        <span className="ref block truncate font-medium text-ink">{o.order_ref}</span>
        <span className="num flex items-center gap-1.5 text-xs text-ink-muted">
          {formatTime(o.placed_at)}
          {c && (
            <>
              <CompanySwatch company={c} />
              <span className="truncate">{c.tradingName}</span>
            </>
          )}
        </span>
      </span>
      <span className="text-right">
        <span className="num block font-medium">{formatPence(o.total_gross_pence)}</span>
        <span className="flex items-center justify-end gap-1 text-xs text-ink-muted">
          <Icon className="size-3.5" aria-hidden />
          {label}
        </span>
      </span>
    </Link>
  );
}
