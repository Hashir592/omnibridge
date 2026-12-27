import { useQuery } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import {
  ArrowRight,
  BellRing,
  ChevronRight,
  Info,
  OctagonAlert,
  TriangleAlert,
  Truck,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { startItem } from '../app/nav.ts';
import { useAppState } from '../app/session.tsx';
import { setupQuery } from '../auth/onboarding.ts';
import { Card, PageHeader } from '../components/Card.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { cn } from '../lib/cn.ts';
import { formatUkDate } from '../lib/dates.ts';
import {
  formatCount,
  formatDate,
  formatInt,
  formatPence,
  formatTime,
  overdueText,
} from '../lib/format.ts';
import { homeApi, type Home, type HomeAlert } from './home-api.ts';
import { OrdersToday } from './home-orders.tsx';
import { TASK, alertText, type Target } from './home-rules.ts';

const weekday = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long' });

const cardLink = 'flex items-center gap-1 text-brand-600 hover:underline';
const rowLink = 'flex min-h-10 items-center gap-2 rounded-ctl px-2 py-1.5 text-13 hover:bg-hover';

/** The search is checked by the page it opens, so the targets of home-rules.ts are plain strings. */
function To({
  target,
  className,
  children,
}: {
  target: Target;
  className: string;
  children: ReactNode;
}) {
  return (
    <Link to={target.to} search={(target.search ?? {}) as never} className={className}>
      {children}
    </Link>
  );
}

/**
 * `/`, where sign-in leads: Home, or the first screen of a user without the Home tab (PERM-3). A new
 * child has no tabs yet (PERM-6), so they are told what to do.
 */
export function HomePage() {
  const { session } = useAppState();
  if (!session) return <div aria-busy className="h-40" />;
  const start = startItem(session);
  if (start?.path === '/') return <Dashboard />;
  if (start) return <Navigate to={start.path} replace />;
  return (
    <div className="px-4 pt-6 lg:px-6">
      <EmptyState
        title="You have no pages yet"
        body="Your admin chooses which tabs and companies you can see. Ask them to add what you need."
      />
    </div>
  );
}

/**
 * Home (HOME-1): what needs action first, then the figures of today. The server sends only the
 * tiles of the user's tabs (HOME-2); one it did not send is simply not here.
 */
function Dashboard() {
  const { session, persona, companyId, company } = useAppState();
  const chosen = companyId === 'all' ? undefined : companyId;
  const q = useQuery({
    queryKey: ['home', persona, chosen],
    queryFn: () => homeApi.home(chosen),
    enabled: !!session,
  });
  const setup = useQuery({ ...setupQuery, enabled: session?.user.isAdmin === true });
  const { data } = q;
  const scope =
    chosen === undefined
      ? `Combined, ${String(session?.companies.length ?? 0)} companies`
      : company(chosen)?.tradingName;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          title="Home"
          sub={
            data &&
            `${weekday.format(new Date(data.today))} ${formatUkDate(data.today)}, ${scope ?? ''}. Updated ${formatTime(data.as_of)}`
          }
        />
        {session?.user.isAdmin && setup.data?.finished === false && (
          <p className="mt-2 text-13">
            <Link
              to="/setup"
              className="inline-flex items-center gap-1 font-medium text-brand-600 hover:underline"
            >
              Finish setting up <ArrowRight className="size-3.5" aria-hidden />
            </Link>
          </p>
        )}
        {data ? (
          <Tiles home={data} />
        ) : q.isError ? (
          <ErrorState
            title="Home could not load"
            body="The server did not answer. Try again in a few minutes."
            action={{ label: 'Try again', onClick: () => void q.refetch() }}
          />
        ) : (
          <Card className="mt-5">
            <LoadingRows rows={4} />
          </Card>
        )}
      </div>
    </div>
  );
}

function Tiles({ home }: { home: Home }) {
  return (
    <div className="mt-5 grid gap-5 lg:grid-cols-3">
      <div className="flex min-w-0 flex-col gap-5 lg:col-span-2">
        <NeedsAction alerts={home.alerts} />
        {(home.orders_today ?? home.sales) && (
          <div className="grid items-start gap-5 md:grid-cols-2">
            {home.orders_today && <OrdersToday rows={home.orders_today} />}
            {home.sales && <Sales rows={home.sales} />}
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-5">
        {home.dispatch && <Dispatch d={home.dispatch} />}
        {home.tasks.length > 0 && <Tasks tasks={home.tasks} />}
        {home.reminders && <Reminders reminders={home.reminders} />}
      </div>
    </div>
  );
}

const SEVERITY: Record<
  HomeAlert['severity'],
  { icon: LucideIcon; className: string; label: string }
> = {
  critical: { icon: OctagonAlert, className: 'text-danger', label: 'Critical' },
  warning: { icon: TriangleAlert, className: 'text-warning', label: 'Warning' },
  info: { icon: Info, className: 'text-ink-muted', label: 'Info' },
};

/** The most severe first, as the server sends them. */
function NeedsAction({ alerts }: { alerts: HomeAlert[] }) {
  const critical = alerts.filter((a) => a.severity === 'critical').length;
  return (
    <Card
      title="Needs action"
      aside={
        alerts.length > 0 && (
          <span className="num text-ink-muted">
            {critical > 0 && <span className="font-medium text-danger">{critical} critical,</span>}{' '}
            {alerts.length} open
          </span>
        )
      }
    >
      {alerts.length === 0 ? (
        <p className="px-5 py-8 text-center text-13 text-ink-muted">
          Nothing needs action right now.
        </p>
      ) : (
        <ul>
          {alerts.map((a) => {
            const { icon: Icon, className, label } = SEVERITY[a.severity];
            const t = alertText(a);
            return (
              <li
                key={a.kind}
                className="flex items-start gap-3 border-b border-divider px-5 py-3.5 last:border-0"
              >
                <Icon className={cn('mt-0.5 size-4 shrink-0', className)} aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-13 font-medium text-ink">
                    <span className="sr-only">{label}: </span>
                    {t.title}
                  </p>
                  <p className="mt-0.5 text-13 text-ink-muted">{t.detail}</p>
                </div>
                <To
                  target={t.target}
                  className="flex h-8 shrink-0 items-center gap-1 rounded-ctl border border-border px-3 text-13 font-medium whitespace-nowrap hover:bg-hover"
                >
                  {t.action}
                  <ChevronRight className="size-4 text-ink-muted" aria-hidden />
                </To>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** The counts of the shipping desk; each row opens it with the same filter. */
function Dispatch({ d }: { d: NonNullable<Home['dispatch']> }) {
  const late = d.overdue.total > 0;
  const row = (label: string, count: typeof d.today, due: string, alarm = false) => (
    <To target={{ to: '/shipping', search: { due } }} className={rowLink}>
      <span className={cn('flex flex-1 items-center gap-1.5', alarm && 'font-medium text-danger')}>
        {alarm && <OctagonAlert className="size-3.5" aria-hidden />}
        {label}
      </span>{' '}
      <span className={cn('num font-medium', alarm && 'text-danger')}>{formatCount(count)}</span>
      <ChevronRight className="size-4 text-ink-muted" aria-hidden />
    </To>
  );
  return (
    <Card title="Dispatch">
      <div className="px-5 pt-4">
        <p className="num text-2xl leading-8 font-semibold">{formatCount(d.awaiting)}</p>
        <p className="text-13 text-ink-muted">orders awaiting dispatch</p>
      </div>
      <div className="mt-3 px-3">
        {row('Past ship-by', d.overdue, 'overdue', late)}
        {row('Due today', d.today, 'today')}
        {row('Due tomorrow', d.tomorrow, 'tomorrow')}
      </div>
      <div className="px-5 pt-2 pb-4">
        <Link
          to="/shipping"
          className="flex h-10 items-center justify-center gap-2 rounded-ctl bg-side text-13 font-medium text-white hover:bg-side-hover"
        >
          <Truck className="size-4" aria-hidden /> Open shipping desk
        </Link>
      </div>
    </Card>
  );
}

const PERIOD = {
  today: 'Today',
  last_7_days: 'Last 7 days',
  last_30_days: 'Last 30 days',
} as const;

function Sales({ rows }: { rows: NonNullable<Home['sales']> }) {
  return (
    <Card
      title="Sales"
      aside={
        <To target={{ to: '/sales-profit' }} className={cardLink}>
          Sales & Profit <ArrowRight className="size-3.5" aria-hidden />
        </To>
      }
    >
      <table className="w-full text-13">
        <thead>
          <tr className="text-left text-xs text-ink-muted">
            <th className="px-5 pt-3 pb-1.5 font-medium">Period</th>
            <th className="px-2 pt-3 pb-1.5 text-right font-medium">Orders</th>
            <th className="px-2 pt-3 pb-1.5 text-right font-medium">Units</th>
            <th className="px-5 pt-3 pb-1.5 text-right font-medium">Sales</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.period} className="border-t border-divider">
              <td className="px-5 py-2.5">
                <To
                  target={{ to: '/sales-profit', search: { period: r.period } }}
                  className="hover:text-brand-600 hover:underline"
                >
                  {PERIOD[r.period]}
                </To>
              </td>
              <td className="num px-2 py-2.5 text-right">{formatInt(r.orders)}</td>
              <td className="num px-2 py-2.5 text-right">{formatInt(r.units)}</td>
              <td className="num px-5 py-2.5 text-right font-medium">
                {formatPence(r.gross_sales_pence)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-5 pt-1 pb-3 text-xs text-ink-muted">
        Gross, including VAT and shipping. Cancelled orders are left out.
      </p>
    </Card>
  );
}

function Tasks({ tasks }: { tasks: Home['tasks'] }) {
  return (
    <Card title="Pending tasks">
      <ul className="px-3 py-2">
        {tasks.map((t) => (
          <li key={t.kind}>
            <To target={TASK[t.kind].target} className={rowLink}>
              <span className="flex-1">{TASK[t.kind].label}</span>{' '}
              <span className="num rounded-full bg-[#e2e5ea] px-2 text-xs leading-[18px] font-medium">
                {formatCount(t.count)}
              </span>
              <ChevronRight className="size-4 text-ink-muted" aria-hidden />
            </To>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The open ones due today or before; the first 5, the longest overdue first (TOOL-1). */
function Reminders({ reminders: { count, items } }: { reminders: NonNullable<Home['reminders']> }) {
  return (
    <Card
      title="Reminders due"
      aside={
        <To target={{ to: '/reminders', search: { due: 'today' } }} className={cardLink}>
          View all {formatCount(count)} <ArrowRight className="size-3.5" aria-hidden />
        </To>
      }
    >
      {items.length === 0 ? (
        <p className="px-5 py-6 text-13 text-ink-muted">No reminders due today.</p>
      ) : (
        <ul className="px-5 py-2">
          {items.map((r) => (
            <li
              key={r.id}
              className="flex items-start gap-3 border-b border-divider py-2.5 text-13 last:border-0"
            >
              <BellRing
                className={cn(
                  'mt-0.5 size-4 shrink-0',
                  r.overdue ? 'text-danger' : 'text-ink-muted',
                )}
                aria-hidden
              />
              <span className="min-w-0 flex-1">{r.title}</span>
              <span
                className={cn('num shrink-0 font-medium', r.overdue && 'text-danger')}
                title={`${formatDate(r.due_at)} ${formatTime(r.due_at)}`}
              >
                {r.overdue ? overdueText(r.due_at) : formatTime(r.due_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
