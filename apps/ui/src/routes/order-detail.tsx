import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import {
  Check,
  ChevronLeft,
  Copy,
  Eye,
  Link2Off,
  MapPinOff,
  OctagonAlert,
  ShieldAlert,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { lastOrdersSearch } from '../app/lastSearch.ts';
import { useAppState } from '../app/session.tsx';
import { ordersApi, type OrderCustomer, type OrderDetail, type OrderGroup } from '../auth/api.ts';
import { ChannelMark, CompanySwatch, STATUS, StatusChip } from '../components/badges.tsx';
import { ReturnToStock } from '../components/ReturnToStock.tsx';
import { NotSameBuyerDialog } from '../components/sameBuyer.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Button } from '../kit/Button.tsx';
import { useToast } from '../kit/Toast.tsx';
import { cn } from '../lib/cn.ts';
import { formatUkDate } from '../lib/dates.ts';
import { formatDate, formatDateTime, formatPence, overdueText } from '../lib/format.ts';
import type { Channel } from '../app/types.ts';
import { OrderProfitCard } from './order-profit-card.tsx';
import { TRACKING_STATE } from './orders-rules.ts';
import {
  AddressCheck,
  OrderLabels,
  PackingSlipButton,
  TrackingPushes,
} from './shipping/orderParts.tsx';

const route = getRouteApi('/orders/$orderId');

/** Order detail (ORD-6). Full buyer details appear only on request, here and on the shipping desk (ORD-5). */
export function OrderDetailPage() {
  return (
    <TabGate tab="orders">
      <OrderPage />
    </TabGate>
  );
}

function OrderPage() {
  const { orderId } = route.useParams();
  const { session, persona } = useAppState();
  const query = useQuery({
    queryKey: ['order', orderId, persona],
    queryFn: () => ordersApi.get(orderId),
    enabled: !!session,
    gcTime: 0, // masked buyer values: dropped from memory as soon as the page closes
    retry: false,
  });

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <Link
          to="/orders"
          search={lastOrdersSearch()}
          className="-ml-1 inline-flex h-8 items-center gap-1 rounded-ctl px-1 text-13 text-ink-muted hover:text-ink"
        >
          <ChevronLeft className="size-4" aria-hidden /> Back to orders
        </Link>
        {query.isError ? (
          <NotFound />
        ) : query.data ? (
          <Detail key={query.data.id} d={query.data} />
        ) : (
          <div aria-busy className="mt-4 h-40" />
        )}
      </div>
    </div>
  );
}

function NotFound() {
  return (
    <Card className="mt-4 max-w-xl p-6">
      <p className="text-sm font-medium">This order is not available</p>
      <p className="mt-1 text-13 text-ink-muted">
        It may belong to a company you cannot see, or the link is wrong. Go back to the list and
        search by order ref.
      </p>
    </Card>
  );
}

function Detail({ d }: { d: OrderDetail }) {
  const { company } = useAppState();
  const c = company(d.company_id);

  return (
    <>
      <div className="mt-2 min-w-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="ref text-[22px] leading-7 font-semibold tracking-[-0.01em]">
            {d.order_ref}
          </h1>
          <CopyButton value={d.order_ref} label="Copy order ref" />
          <StatusChip status={d.status} />
          <span className="text-xs text-ink-muted" title="The channel's own status">
            {d.raw_status}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-13 text-ink-muted">
          <span className="inline-grid grid-cols-[18px_auto] items-center gap-x-2">
            <ChannelMark channel={d.provider as Channel} />
          </span>
          <span>{d.channel_account_name ?? 'Another company’s account'}</span>
          {c && (
            <span className="inline-flex items-center gap-1.5">
              <CompanySwatch company={c} />
              {c.tradingName}
            </span>
          )}
          <span className="num">Placed {formatDateTime(d.placed_at)}</span>
          <span className="ml-auto">
            <PackingSlipButton orderId={d.id} orderRef={d.order_ref} />
          </span>
        </div>
      </div>

      <Alerts d={d} />

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Items d={d} />
          <Vat d={d} />
          <OrderProfitCard orderId={d.id} />
          {d.refunds.length > 0 && <Refunds d={d} />}
          <History d={d} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <Customer d={d} />
          {d.same_buyer && <SameBuyer orderId={d.id} group={d.same_buyer} />}
          <Shipping d={d} />
          <Notes d={d} />
        </div>
      </div>
    </>
  );
}

/* ---------- building blocks ---------- */

function Card({
  title,
  aside,
  className,
  children,
}: {
  title?: string;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn('rounded-card border border-border bg-card shadow-card', className)}>
      {title && (
        <header className="flex items-center gap-3 border-b border-divider px-5 py-3.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {aside && <div className="ml-auto">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      aria-label={done ? 'Copied' : label}
      title={done ? 'Copied' : label}
      onClick={() => {
        if ('clipboard' in navigator) void navigator.clipboard.writeText(value);
        setDone(true);
        setTimeout(() => {
          setDone(false);
        }, 1500);
      }}
      className="grid size-7 place-items-center rounded-ctl text-ink-muted hover:bg-hover hover:text-ink"
    >
      {done ? (
        <Check className="size-4 text-success" aria-hidden />
      ) : (
        <Copy className="size-4" aria-hidden />
      )}
    </button>
  );
}

/** A label for figures that are not final (PRD signal labels). */
function Signal({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 items-center rounded-full border border-border px-2 text-[11px] font-medium text-ink-muted">
      {children}
    </span>
  );
}

const Row = ({
  label,
  value,
  strong,
  muted,
}: {
  label: ReactNode;
  value: ReactNode;
  strong?: boolean;
  muted?: boolean;
}) => (
  <div
    className={cn(
      'flex items-baseline justify-between gap-4 py-1.5 text-13',
      strong && 'font-semibold text-ink',
      muted && 'text-ink-muted',
    )}
  >
    <span>{label}</span>
    <span className="num">{value}</span>
  </div>
);

const percent = (bp: number) => `${String(bp / 100)}%`;

/* ---------- alerts: plain lines, no tinted boxes ---------- */

function Alerts({ d }: { d: OrderDetail }) {
  const items: Array<{
    tone: 'danger' | 'warning';
    icon: LucideIcon;
    title: string;
    body: string;
  }> = [];
  if (d.status === 'awaiting_dispatch' && d.ship_by && Date.parse(d.ship_by) < Date.now())
    items.push({
      tone: 'danger',
      icon: OctagonAlert,
      title: `Past ship-by: ${overdueText(d.ship_by).toLowerCase()}`,
      body: `It was due by ${formatDateTime(d.ship_by)}. Late dispatch counts against account health.`,
    });
  if (d.flags.includes('oversold'))
    items.push({
      tone: 'danger',
      icon: OctagonAlert,
      title: 'Oversold',
      body: 'Stock went below zero when this order arrived. Check the shelf before packing.',
    });
  if (d.flags.includes('unmapped'))
    items.push({
      tone: 'warning',
      icon: Link2Off,
      title: 'Unmapped item',
      body: 'An item is not linked to a Master SKU, so stock is not updated and VAT counts at the default rate. Map it in Stock & Catalogue.',
    });
  if (d.flags.includes('address_shortened'))
    items.push({
      tone: 'warning',
      icon: MapPinOff,
      title: 'Address shortened',
      body: "The address was cut to fit the carrier's field limits. Check it before printing the label.",
    });
  if (d.flags.includes('tracking_not_confirmed'))
    items.push({
      tone: 'warning',
      icon: TriangleAlert,
      title: 'Tracking not confirmed',
      body: 'The channel has not confirmed the tracking 4 hours after the label. OmniBridge keeps retrying.',
    });
  const changed = d.flags.includes('address_changed_after_label');
  if (items.length === 0 && !changed) return null;
  return (
    <ul className="mt-4 flex flex-col gap-1.5">
      {changed && <AddressCheck orderId={d.id} />}
      {items.map((a) => {
        const Icon = a.icon;
        const tone = a.tone === 'danger' ? 'text-danger' : 'text-warning';
        return (
          <li key={a.title} className="flex items-start gap-2 text-13">
            <Icon className={cn('mt-0.5 size-4 shrink-0', tone)} aria-hidden />
            <p>
              <span className={cn('font-semibold', a.tone === 'danger' ? tone : 'text-ink')}>
                {a.title}.{' '}
              </span>
              <span className="text-ink">{a.body}</span>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/* ---------- left column ---------- */

function Items({ d }: { d: OrderDetail }) {
  const m = d.money;
  return (
    <Card title={`Items (${String(d.item_count)})`}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-13">
          <thead>
            <tr className="border-b border-divider text-left text-xs text-ink-muted">
              <th className="px-5 py-2.5 font-medium">Item</th>
              <th className="px-3 py-2.5 text-right font-medium">Qty</th>
              <th className="px-3 py-2.5 text-right font-medium">Unit price</th>
              <th className="px-3 py-2.5 text-right font-medium">VAT rate</th>
              <th className="px-5 py-2.5 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            {d.lines.map((l) => (
              <tr key={l.id} className="border-b border-divider align-top last:border-0">
                <td className="px-5 py-3">
                  <div className="font-medium text-ink">{l.title ?? 'Untitled item'}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-ink-muted">
                    {l.sku && <span>SKU {l.sku}</span>}
                    {l.external_sku && l.external_sku !== l.sku && (
                      <span>Channel SKU {l.external_sku}</span>
                    )}
                  </div>
                  {l.sku_id === null && (
                    <div className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-warning">
                      <Link2Off className="size-3.5" aria-hidden /> Not mapped to a Master SKU
                    </div>
                  )}
                  {l.oversold && (
                    <div className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-danger">
                      <OctagonAlert className="size-3.5" aria-hidden /> Oversold
                    </div>
                  )}
                </td>
                <td className="num px-3 py-3 text-right">{l.quantity}</td>
                <td className="num px-3 py-3 text-right">{formatPence(l.unit_gross_pence)}</td>
                <td className="num px-3 py-3 text-right text-ink-muted">
                  {percent(l.vat_rate_bp)}
                  {l.provisional && (
                    <span className="mt-1 block">
                      <Signal>Provisional</Signal>
                    </span>
                  )}
                </td>
                <td className="num px-5 py-3 text-right font-medium">
                  {formatPence(l.line_gross_pence)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex justify-end border-t border-divider px-5 py-3">
        <div className="w-full max-w-72">
          <Row label="Items" value={formatPence(m.goods_pence)} />
          <Row
            label="Shipping charged"
            value={m.shipping_pence ? formatPence(m.shipping_pence) : 'Free'}
          />
          {m.discount_pence > 0 && <Row label="Discounts" value={formatPence(-m.discount_pence)} />}
          <div className="mt-1 border-t border-divider pt-1">
            <Row label="Total paid" value={formatPence(m.gross_pence)} strong />
          </div>
          <Row label="Includes VAT" value={formatPence(m.vat_pence)} muted />
          {m.refunded_pence > 0 && (
            <Row label="Refunded" value={formatPence(-m.refunded_pence)} muted />
          )}
          {m.amounts_differ.map((why) => (
            <p key={why} className="mt-1 flex items-start gap-1.5 text-xs text-warning">
              <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
              <span className="text-ink">{AMOUNTS_DIFFER[why]}</span>
            </p>
          ))}
        </div>
      </div>
    </Card>
  );
}

/** Why the pence here differ from the channel's, in plain words (ORD-6). */
const AMOUNTS_DIFFER: Record<OrderDetail['money']['amounts_differ'][number], string> = {
  channel_total: 'The channel states a different total for this order.',
  late_change: 'The channel later sent different amounts or items. Nothing here was changed.',
  refund_above: 'Refunds come to more than the order. VAT was given back up to what was left.',
};

const VAT_TYPE: Record<NonNullable<OrderDetail['lines'][number]['vat_type']>, string> = {
  standard: 'Standard',
  reduced: 'Reduced',
  zero: 'Zero-rated',
  no_vat: 'No VAT',
};

/** VAT-3: one row per rate group, VAT rounded once on the group; the tax point decides the quarter. */
function Vat({ d }: { d: OrderDetail }) {
  const groups = d.money.vat_groups;
  return (
    <Card
      title="VAT"
      aside={
        <span className="num text-xs text-ink-muted">
          Tax point {formatUkDate(d.tax_point_date)}
        </span>
      }
    >
      <div className="overflow-x-auto">
        <table aria-label="VAT on this order" className="w-full border-collapse text-13">
          <thead>
            <tr className="h-10 bg-rail text-xs text-ink-muted">
              <th scope="col" className="border-b border-divider pl-5 text-left font-medium">
                Rate
              </th>
              {['Net', 'VAT', 'Gross'].map((h) => (
                <th
                  key={h}
                  scope="col"
                  className="border-b border-divider px-4 text-right font-medium last:pr-5"
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr
                key={`${g.vat_type ?? 'none'}-${String(g.rate_bp)}`}
                className="border-b border-divider last:border-0"
              >
                <th scope="row" className="py-2 pl-5 text-left font-normal">
                  <span className="flex items-center gap-2">
                    {g.vat_type ? VAT_TYPE[g.vat_type] : 'Default rate'} {percent(g.rate_bp)}
                    {g.provisional && <Signal>Provisional</Signal>}
                  </span>
                </th>
                <td className="num px-4 text-right">{formatPence(g.net_pence)}</td>
                <td className="num px-4 text-right">{formatPence(g.vat_pence)}</td>
                <td className="num px-4 pr-5 text-right">{formatPence(g.gross_pence)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {groups.some((g) => g.provisional) && (
        <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
          Provisional: an unmapped item counts at the workspace default rate until it is mapped.
        </p>
      )}
      {d.money.refunded_vat_pence > 0 && (
        <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
          Refunds gave back {formatPence(d.money.refunded_vat_pence)} of VAT at the original rates.
        </p>
      )}
    </Card>
  );
}

function Refunds({ d }: { d: OrderDetail }) {
  return (
    <Card title="Refunds">
      <ul className="px-5 py-2">
        {d.refunds.map((r) => (
          <li key={r.id} className="border-b border-divider py-2.5 text-13 last:border-0">
            <div className="flex items-baseline justify-between gap-4">
              <span className="num">{formatDateTime(r.refunded_at)}</span>
              <span className="num font-medium">{formatPence(r.amount_pence)}</span>
            </div>
            <div className="num mt-0.5 flex flex-wrap justify-between gap-x-4 text-xs text-ink-muted">
              <span>
                {r.lines
                  .map(
                    (l) =>
                      `${l.sku ?? 'Unmapped item'}${l.quantity ? ` × ${String(l.quantity)}` : ''}`,
                  )
                  .join(', ') || 'Whole order'}
              </span>
              <span>
                VAT {formatPence(r.vat_pence)} ·{' '}
                {r.return_to_stock ? 'Back to stock' : 'Not back to stock'}
              </span>
            </div>
            {!r.return_to_stock && !d.flags.includes('fba') && (
              <div className="mt-2 flex justify-end">
                <ReturnToStock orderId={d.id} refundId={r.id} orderRef={d.order_ref} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function History({ d }: { d: OrderDetail }) {
  const h = [...d.history].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <Card title="History">
      <ol className="px-5 py-4">
        {h.map((e, i) => (
          <li
            key={`${e.at}-${e.raw_status}-${String(i)}`}
            className="relative grid grid-cols-[132px_16px_minmax(0,1fr)] gap-x-3 pb-4 last:pb-0"
          >
            <span className="num pt-px text-xs text-ink-muted">{formatDateTime(e.at)}</span>
            <span aria-hidden className="relative flex justify-center">
              <span
                className={cn(
                  'mt-1 size-2.5 rounded-full border-2',
                  i === h.length - 1 ? 'border-side bg-side' : 'border-[#b9c0ca] bg-card',
                )}
              />
              {i < h.length - 1 && <span className="absolute top-4 -bottom-4 w-px bg-border" />}
            </span>
            <span className="text-13">
              <span className="font-medium text-ink">
                {e.status ? STATUS[e.status].label : 'Update from the channel'}
              </span>
              <span className="text-ink-muted"> · {e.raw_status}</span>
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/* ---------- right column ---------- */

/**
 * ORD-5 / ORD-6: masked values first; the full record only when the user asks, and every ask is
 * logged. It lives in this component's state only: never in the query cache or browser storage.
 */
function Customer({ d }: { d: OrderDetail }) {
  const [full, setFull] = useState<OrderCustomer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (d.customer_state === 'deleted')
    return (
      <Card title="Customer">
        <p className="px-5 py-4 text-13 text-ink-muted">
          Customer details deleted
          {d.customer_deleted_at ? ` on ${formatDate(d.customer_deleted_at)}` : ''} under the 30-day
          rule.
        </p>
      </Card>
    );
  if (d.customer_state === 'none' || !d.buyer)
    return (
      <Card title="Customer">
        <p className="px-5 py-4 text-13 text-ink-muted">
          {d.flags.includes('fba')
            ? 'Fulfilled by Amazon: buyer details are not kept here.'
            : 'No customer details are held for this order.'}
        </p>
      </Card>
    );

  const reveal = async () => {
    setBusy(true);
    setError(null);
    const r = await ordersApi.customer(d.id);
    setBusy(false);
    if (r.ok) setFull(r.body as OrderCustomer);
    else
      setError(
        r.status === 404
          ? 'The customer details are no longer held.'
          : 'The details could not be shown. Try again.',
      );
  };

  return (
    <Card title="Customer">
      {full ? (
        <address className="px-5 pt-4 pb-3 text-13 leading-5 not-italic">
          {full.name && <div className="text-sm font-semibold text-ink">{full.name}</div>}
          {[full.address_line1, full.address_line2, full.town, full.county].map(
            (l, i) => l && <div key={`${String(i)}-${l}`}>{l}</div>,
          )}
          {full.postcode && <div className="font-medium">{full.postcode}</div>}
          {full.country && <div className="text-ink-muted">{full.country}</div>}
          {full.phone && <div className="num mt-2 text-ink-muted">{full.phone}</div>}
          {full.email && <div className="text-ink-muted">{full.email}</div>}
          {full.buyer_username && <div className="text-ink-muted">{full.buyer_username}</div>}
          {full.delivery_instructions && (
            <div className="mt-2 text-ink-muted">Note: {full.delivery_instructions}</div>
          )}
        </address>
      ) : (
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 text-13">
          <div>
            <div className="font-medium text-ink">{d.buyer.name ?? '-'}</div>
            <div className="num text-ink-muted">{d.buyer.postcode ?? ''}</div>
          </div>
          <Button size="sm" disabled={busy} onClick={() => void reveal()}>
            <Eye className="size-4" aria-hidden /> {busy ? 'Opening…' : 'Show full details'}
          </Button>
        </div>
      )}
      {error && (
        <p className="flex items-start gap-1.5 px-5 pb-3 text-xs text-danger">
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          {error}
        </p>
      )}
      <p className="flex items-start gap-2 border-t border-divider px-5 py-3 text-xs text-ink-muted">
        <Eye className="mt-px size-3.5 shrink-0" aria-hidden />
        Each view of the full details is logged with your name and the time.
      </p>
    </Card>
  );
}

const GROUP_WARNING: Record<OrderGroup['warnings'][number], string> = {
  different_ship_by: 'The orders have different ship-by dates: ship by the earliest.',
  different_service: 'One order paid for a faster service.',
  address_shortened: 'An address was shortened to fit the carrier.',
  unmapped: 'An item is not mapped to a Master SKU.',
};

/** C3.3 / ORD-9: the other orders from the same buyer, with "Not the same buyer" and remove. */
function SameBuyer({ orderId, group }: { orderId: string; group: OrderGroup }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [dismissing, setDismissing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const remove = async (memberId: string, ref: string) => {
    if (reason.trim() === '') return;
    setBusy(true);
    const r = await ordersApi.removeFromGroup(group.id, memberId, reason.trim());
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'The order could not be removed. Try again.', tone: 'error' });
      return;
    }
    setRemoving(null);
    setReason('');
    void qc.invalidateQueries();
    toast({
      title: `${ref} removed from the group`,
      description: 'It now ships on its own. The reason is kept in the audit log.',
      tone: 'success',
    });
  };

  return (
    <Card
      title="Same buyer"
      aside={<span className="num text-xs text-ink-muted">{group.members.length} orders</span>}
    >
      <ul className="px-5 py-2">
        {group.members.map((m) => (
          <li key={m.id} className="border-b border-divider py-2.5 text-13 last:border-0">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                {m.id === orderId ? (
                  <span className="ref font-medium">{m.order_ref} (this order)</span>
                ) : (
                  <Link
                    to="/orders/$orderId"
                    params={{ orderId: m.id }}
                    className="ref font-medium whitespace-nowrap text-brand-600 hover:underline"
                  >
                    {m.order_ref}
                  </Link>
                )}
                <span className="num block text-xs text-ink-muted">
                  Placed {formatDateTime(m.placed_at)} · {STATUS[m.status].label}
                </span>
              </div>
              {group.state === 'open' && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={removing === m.id}
                  onClick={() => {
                    setRemoving(removing === m.id ? null : m.id);
                    setReason('');
                  }}
                >
                  Remove
                </Button>
              )}
            </div>
            {removing === m.id && (
              <div className="mt-2 flex flex-col gap-2">
                <label className="text-xs text-ink-muted" htmlFor={`why-${m.id}`}>
                  Why does {m.order_ref} ship on its own? Kept in the audit log. Do not enter
                  customer details.
                </label>
                <input
                  id={`why-${m.id}`}
                  value={reason}
                  maxLength={500}
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                  className="h-8 rounded-ctl border border-border bg-card px-2 text-13 outline-none focus:border-brand-600"
                />
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy || reason.trim() === ''}
                    onClick={() => void remove(m.id, m.order_ref)}
                  >
                    Remove from group
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setRemoving(null);
                    }}
                  >
                    Keep
                  </Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {(group.warnings.length > 0 || group.earliest_ship_by) && (
        <ul className="flex flex-col gap-1 border-t border-divider px-5 py-3 text-xs">
          {group.earliest_ship_by && (
            <li className="num text-ink-muted">
              Earliest ship-by {formatDateTime(group.earliest_ship_by)}
            </li>
          )}
          {group.warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5">
              <TriangleAlert className="mt-px size-3.5 shrink-0 text-warning" aria-hidden />
              <span>{GROUP_WARNING[w]}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center justify-between gap-3 border-t border-divider px-5 py-3">
        <p className="text-xs text-ink-muted">Same buyer and address on this channel account.</p>
        {group.state === 'open' && (
          <Button
            size="sm"
            onClick={() => {
              setDismissing(true);
            }}
          >
            Not the same buyer…
          </Button>
        )}
      </div>
      {dismissing && (
        <NotSameBuyerDialog
          group={{
            id: group.id,
            size: group.members.length,
            memberRefs: group.members.map((m) => m.order_ref),
          }}
          onOpenChange={(o) => {
            if (!o) setDismissing(false);
          }}
        />
      )}
    </Card>
  );
}

function Shipping({ d }: { d: OrderDetail }) {
  return (
    <Card title="Shipping">
      <dl className="px-5 py-3 text-13">
        <div className="flex justify-between gap-4 py-1.5">
          <dt className="text-ink-muted">Ship by</dt>
          <dd className="num text-right">{d.ship_by ? formatDateTime(d.ship_by) : '-'}</dd>
        </div>
        {d.dispatched_at && (
          <div className="flex justify-between gap-4 py-1.5">
            <dt className="text-ink-muted">Dispatched</dt>
            <dd className="num text-right">
              {formatDateTime(d.dispatched_at)}
              {d.dispatch_estimated && <span className="text-ink-muted"> (estimated)</span>}
            </dd>
          </div>
        )}
        {d.delivered_at && (
          <div className="flex justify-between gap-4 py-1.5">
            <dt className="text-ink-muted">Delivered</dt>
            <dd className="num text-right">{formatDateTime(d.delivered_at)}</dd>
          </div>
        )}
        <div className="flex justify-between gap-4 py-1.5">
          <dt className="text-ink-muted">Label</dt>
          <dd className="text-right">{d.shipping_status ?? 'No label yet'}</dd>
        </div>
        <div className="flex justify-between gap-4 py-1.5">
          <dt className="text-ink-muted">Tracking to channel</dt>
          <dd
            className={cn(
              'max-w-44 text-right',
              d.tracking_state === 'confirmed' && 'text-success',
              d.tracking_state === 'failed' && 'font-medium text-danger',
              !d.tracking_state && 'text-ink-muted',
            )}
          >
            {d.tracking_state
              ? TRACKING_STATE[d.tracking_state]
              : 'Nothing to send until a label exists'}
          </dd>
        </div>
      </dl>
      {d.provider === 'amazon' && !d.flags.includes('fba') && (
        // AMZ-14: own Evri or DPD labels are not covered by Amazon's Buy Shipping claims (an FBA
        // order is Amazon's to ship).
        <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
          Labels bought here have no Amazon Buy Shipping claims protection. Tracking is sent to
          Amazon for you.
        </p>
      )}
      <OrderLabels orderRef={d.order_ref} shipments={d.shipments} />
      <TrackingPushes orderId={d.id} />
    </Card>
  );
}

function Notes({ d }: { d: OrderDetail }) {
  const toast = useToast();
  const [saved, setSaved] = useState({ notes: d.notes, at: d.notes_updated_at });
  const [draft, setDraft] = useState(d.notes ?? '');
  const [busy, setBusy] = useState(false);
  const changed = draft.trim() !== (saved.notes ?? '');

  const save = async () => {
    setBusy(true);
    const r = await ordersApi.setNotes(d.id, draft.trim());
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'The notes could not be saved. Try again.', tone: 'error' });
      return;
    }
    const body = r.body as { notes: string | null; notes_updated_at: string };
    setSaved({ notes: body.notes, at: body.notes_updated_at });
    setDraft(body.notes ?? '');
  };

  return (
    <Card title="Internal notes">
      <p className="mx-5 mt-4 flex items-start gap-2 text-xs text-ink">
        <ShieldAlert className="mt-px size-3.5 shrink-0 text-ink-muted" aria-hidden />
        Do not store customer details here.
      </p>
      <form
        className="px-5 pt-3 pb-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (changed) void save();
        }}
      >
        <label htmlFor="order-notes" className="sr-only">
          Internal notes
        </label>
        <textarea
          id="order-notes"
          value={draft}
          maxLength={2000}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          rows={3}
          placeholder="A note for the team"
          className="w-full resize-y rounded-ctl border border-border bg-card px-3 py-2 text-13 outline-none placeholder:text-ink-muted focus:border-brand-600"
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="num text-xs text-ink-muted">
            {saved.at ? `Saved ${formatDateTime(saved.at)}` : ''}
          </span>
          <Button size="sm" type="submit" disabled={!changed || busy}>
            {busy ? 'Saving…' : 'Save notes'}
          </Button>
        </div>
      </form>
    </Card>
  );
}
