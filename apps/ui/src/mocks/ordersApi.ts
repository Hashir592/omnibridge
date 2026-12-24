/**
 * MSW mock of the M10 order routes (T-1001, T-1002) for the T-0318 screens. It follows the
 * contract in packages/contract/src/routes/orders.ts and is built on the mock-up orders, so the
 * home page, the shipping desk and these screens show the same orders. Synthetic data only.
 *
 * - Lists never carry full buyer details: masked name and postcode only (ORD-5).
 * - The full record comes only from POST /orders/:id/customer, and every call is logged.
 * - Buyer search is a POST with the values in the body (ORD-2).
 */
import { HttpResponse, http } from 'msw/http';
import type {
  OrderCustomer,
  OrderDetail,
  OrderGroup as ContractGroup,
  OrderRow as ContractRow,
  ReturnRow,
} from '../auth/api.ts';
import { channelAccounts, orders } from './data.ts';
import { orderDetail, orderSkus } from './detail.ts';
import { computeGroups, dismissGroup, removeFromGroup, type OrderGroup } from './groups.ts';
import { uid } from './ids.ts';
import { orderPage } from './orderList.ts';
import { channelOn, currentSession } from './session.ts';
import { shipmentsOf } from './shippingApi.ts';
import type { OrderRow } from './types.ts';

/** Mock of the ORD-5 audit: every full PII view is recorded (user, order, time). */
export const customerViewLog: Array<{ user: string; orderId: string; at: string }> = [];

const notes = new Map<string, { notes: string | null; at: string }>();

const DAY = 86_400_000;
const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' });
const dayOf = (iso: string) => londonDay.format(new Date(iso));

const hasOrdersTab = () => {
  const tabs = currentSession().tabs;
  return tabs.includes('orders') || tabs.includes('shipping');
};
const forbidden = () => HttpResponse.json({ code: 'forbidden' }, { status: 403 });
const notFound = () => HttpResponse.json({ code: 'not_found' }, { status: 404 });

/** The user's permitted orders, in one company or Combined (invariant 4). */
function permitted(companyId: string | null): OrderRow[] {
  const allowed = new Set(currentSession().companies.map((c) => c.id));
  return orders.filter(
    (o) =>
      allowed.has(o.companyId) && channelOn(o.channel) && (!companyId || o.companyId === companyId),
  );
}

/**
 * Whether the buyer's details are held (ORD-6): gone 25 days after delivery or at cancellation,
 * never held for FBA orders (Amazon ships those).
 */
function customerState(o: OrderRow): {
  state: ContractRow['customer_state'];
  deletedAt: string | null;
} {
  if (o.flags.includes('fba')) return { state: 'none', deletedAt: null };
  const placed = Date.parse(o.placedAt);
  if (o.status === 'cancelled')
    return { state: 'deleted', deletedAt: new Date(placed + DAY).toISOString() };
  const settled = ['delivered', 'returned', 'refunded', 'partly_refunded'].includes(o.status);
  const gone = placed + 30 * DAY;
  if (settled && gone < Date.now())
    return { state: 'deleted', deletedAt: new Date(gone).toISOString() };
  return { state: 'present', deletedAt: null };
}

const TRACKING: Record<OrderRow['tracking'], ContractRow['tracking_state']> = {
  none: null,
  pending: 'pending',
  pushed: 'sent',
  confirmed: 'confirmed',
  not_confirmed: 'failed',
};

function toRow(o: OrderRow, group: ContractRow['group']): ContractRow {
  const skus = orderSkus(o);
  const { state } = customerState(o);
  const [name, postcode] = o.shipToMasked.split(', ');
  return {
    id: o.id,
    provider: o.channel,
    channel_account_id: o.channelAccountId,
    channel_account_name: channelAccounts.find((a) => a.id === o.channelAccountId)?.name ?? null,
    company_id: o.companyId,
    order_ref: o.ref,
    placed_at: o.placedAt,
    first_sku: skus[0]?.sku ?? null,
    more_skus: skus.slice(1).map((l) => l.sku),
    status: o.status,
    raw_status: RAW[o.channel][o.status],
    item_count: o.itemCount,
    total_gross_pence: o.totalPence,
    ship_by: o.shipBy,
    shipping_status: o.shipping ? `${o.shipping.carrier} · ${o.shipping.service}` : null,
    tracking_state: TRACKING[o.tracking],
    flags: o.flags,
    customer_state: state,
    buyer: state === 'present' ? { name: name ?? null, postcode: postcode ?? null } : null,
    group,
  };
}

/** The channel's own status words beside the normalised one (ORD-3). */
const RAW: Record<OrderRow['channel'], Record<OrderRow['status'], string>> = {
  amazon: {
    pending_payment: 'Pending',
    awaiting_dispatch: 'Unshipped',
    label_created: 'Unshipped',
    dispatched: 'Shipped',
    delivered: 'Shipped',
    cancelled: 'Canceled',
    partly_refunded: 'Shipped',
    refunded: 'Shipped',
    returned: 'Shipped',
  },
  ebay: {
    pending_payment: 'NOT_STARTED',
    awaiting_dispatch: 'NOT_STARTED',
    label_created: 'NOT_STARTED',
    dispatched: 'FULFILLED',
    delivered: 'FULFILLED',
    cancelled: 'CANCELED',
    partly_refunded: 'FULFILLED',
    refunded: 'FULFILLED',
    returned: 'FULFILLED',
  },
  website: {
    pending_payment: 'pending',
    awaiting_dispatch: 'processing',
    label_created: 'processing',
    dispatched: 'completed',
    delivered: 'completed',
    cancelled: 'cancelled',
    partly_refunded: 'completed',
    refunded: 'refunded',
    returned: 'completed',
  },
};

type Query = URLSearchParams;

/** ORD-2 filters other than buyer search, on the user's permitted orders. */
function filtered(p: Query): OrderRow[] {
  const from = p.get('from');
  const to = p.get('to');
  const provider = p.get('provider');
  return permitted(p.get('company_id')).filter((o) => {
    if (provider && o.channel !== provider) return false;
    const day = dayOf(o.placedAt);
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });
}

/** One page in the contract's shape, through the mock-up list (groups sort and page as one). */
function page(base: OrderRow[], p: Query) {
  const limit = [20, 50, 100].includes(Number(p.get('limit'))) ? Number(p.get('limit')) : 50;
  const pageNo = Math.max(1, Number(p.get('page') ?? 1) || 1);
  const shipBy = p.get('ship_by');
  const legacy = new URLSearchParams();
  const set = (k: string, v: string | null) => {
    if (v) legacy.set(k, v);
  };
  set(
    'view',
    shipBy === 'today'
      ? 'today'
      : shipBy === 'overdue'
        ? 'overdue'
        : p.get('any_flag') === 'true'
          ? 'flagged'
          : null,
  );
  set('channel', p.get('channel_account_id'));
  set('status', p.get('status'));
  set('flag', p.get('flag'));
  set('q', p.get('q'));
  legacy.set('limit', String(limit));
  legacy.set('cursor', String((pageNo - 1) * limit));
  const res = orderPage(base, legacy);
  const items = res.items.map((o) =>
    toRow(
      o,
      o.group
        ? {
            id: o.group.id,
            size: o.group.size,
            position: o.group.index + 1,
            hidden: o.group.hidden,
          }
        : null,
    ),
  );
  return { items, page: pageNo, limit, total: res.total, totalCapped: false };
}

function groupShape(g: OrderGroup, scope: OrderRow[]): ContractGroup {
  const members = g.memberIds.flatMap((id) => {
    const m = scope.find((x) => x.id === id);
    return m ? [m] : [];
  });
  const warnings: ContractGroup['warnings'] = [];
  if (new Set(members.map((m) => dayOf(m.shipBy))).size > 1) warnings.push('different_ship_by');
  if (new Set(members.map((m) => m.delivery)).size > 1) warnings.push('different_service');
  if (members.some((m) => m.flags.includes('address_shortened')))
    warnings.push('address_shortened');
  if (members.some((m) => m.flags.includes('unmapped'))) warnings.push('unmapped');
  const earliest = members.reduce<OrderRow | undefined>(
    (a, m) => (!a || m.shipBy < a.shipBy ? m : a),
    undefined,
  );
  return {
    id: g.id,
    channel_account_id: g.channelAccountId,
    state: 'open',
    members: members.map((m) => ({
      id: m.id,
      order_ref: m.ref,
      placed_at: m.placedAt,
      status: m.status,
      ship_by: m.shipBy,
    })),
    warnings,
    earliest_ship_by: earliest?.shipBy ?? null,
  };
}

const HISTORY: Array<[RegExp, OrderRow['status'] | null]> = [
  [/^Order placed/, 'pending_payment'],
  [/^Payment confirmed/, 'awaiting_dispatch'],
  [/^Label created/, 'label_created'],
  [/^Dispatched/, 'dispatched'],
  [/^Delivered/, 'delivered'],
  [/^Cancelled/, 'cancelled'],
  [/^Returned/, 'returned'],
  [/^Refunded in full/, 'refunded'],
  [/^Partly refunded/, 'partly_refunded'],
];

function detail(o: OrderRow): OrderDetail {
  const d = orderDetail(o);
  const scope = permitted(null);
  const g = computeGroups(scope).find((x) => x.memberIds.includes(o.id));
  const { deletedAt } = customerState(o);
  const vatOf = (gross: number) => Math.round(gross / 6);
  const lines = d.lines.map((l, i) => {
    const line = l.unitPence * l.qty;
    const shipping = i === 0 ? d.money.shippingPence : 0;
    return {
      id: uid(`${o.id}:line:${String(i)}`),
      external_line_id: `${o.ref}-${String(i + 1)}`,
      sku_id: l.mapped ? uid(`sku:${l.sku}`) : null,
      sku: l.mapped ? l.sku : null,
      external_sku: l.externalSku,
      title: l.title,
      quantity: l.qty,
      unit_gross_pence: l.unitPence,
      line_gross_pence: line,
      discount_pence: 0,
      shipping_pence: shipping,
      vat_type: l.mapped ? ('standard' as const) : null,
      vat_rate_bp: 2000,
      vat_pence: vatOf(line + shipping),
      cogs_pence: l.mapped ? Math.round(line * 0.34) : null,
      provisional: !l.mapped,
      oversold: i === 0 && o.flags.includes('oversold'),
    };
  });
  const gross = d.money.totalPence;
  const vat = vatOf(gross);
  const refunded = d.money.refundPence;
  const refundAt = d.history.find((h) => /refunded/i.test(h.label))?.at ?? o.placedAt;
  const saved = notes.get(o.id);
  const firstNote = d.notes[0];
  return {
    ...toRow(o, null),
    group: g
      ? { id: g.id, size: g.memberIds.length, position: g.memberIds.indexOf(o.id) + 1, hidden: 0 }
      : null,
    // ADR-096 (1): the labels live in the shipping mock.
    shipments: shipmentsOf(o.id),
    paid_at: o.status === 'pending_payment' ? null : (d.history[1]?.at ?? null),
    dispatched_at: d.dispatchedAt,
    dispatch_estimated: d.dispatchEstimated && d.dispatchedAt !== null,
    delivered_at: d.history.find((h) => h.label === 'Delivered')?.at ?? null,
    cancelled_at: d.history.find((h) => h.label.startsWith('Cancelled'))?.at ?? null,
    tax_point_date: dayOf(o.placedAt),
    ship_to_country: 'GB',
    lines,
    money: {
      goods_pence: d.money.itemsGross,
      discount_pence: 0,
      shipping_pence: d.money.shippingPence,
      gross_pence: gross,
      vat_pence: vat,
      net_pence: gross - vat,
      refunded_pence: refunded,
      refunded_vat_pence: vatOf(refunded),
      vat_groups: [
        {
          vat_type: lines.every((l) => l.vat_type) ? 'standard' : null,
          rate_bp: 2000,
          gross_pence: gross,
          vat_pence: vat,
          net_pence: gross - vat,
          provisional: lines.some((l) => l.provisional),
        },
      ],
      amounts_differ: d.money.amountsDiffer,
    },
    history: d.history.map((h) => {
      const status = HISTORY.find(([re]) => re.test(h.label))?.[1] ?? null;
      return { at: h.at, status, raw_status: status ? RAW[o.channel][status] : h.label };
    }),
    refunds:
      refunded > 0
        ? [
            {
              id: uid(`${o.id}:refund`),
              external_refund_id: `R-${o.ref}`,
              refunded_at: refundAt,
              amount_pence: refunded,
              vat_pence: vatOf(refunded),
              lines: lines.slice(0, 1).map((l) => ({
                order_line_id: l.id,
                sku: l.sku,
                quantity: o.status === 'refunded' ? l.quantity : 0,
                amount_pence: refunded,
              })),
              return_to_stock: returned.has(o.id),
            },
          ]
        : [],
    notes: saved ? saved.notes : (firstNote?.text ?? null),
    notes_updated_at: saved ? saved.at : (firstNote?.at ?? null),
    customer_deleted_at: deletedAt,
    same_buyer: g ? groupShape(g, scope) : null,
  };
}

function findOrder(id: string): OrderRow | undefined {
  return permitted(null).find((o) => o.id === id);
}

const REASONS = [
  'CR-DEFECTIVE',
  'CR-UNWANTED_ITEM',
  'CR-NOT_AS_DESCRIBED',
  'CR-DAMAGED_BY_CARRIER',
];

/** Amazon's returns report (ORD-7): a row beside the refund, if any, for the same order. */
function amazonReturns(p: Query): ReturnRow[] {
  return filtered(p)
    .filter(
      (o) =>
        o.channel === 'amazon' &&
        !o.flags.includes('fba') &&
        (o.status === 'returned' || o.status === 'refunded') &&
        (!p.get('channel_account_id') || o.channelAccountId === p.get('channel_account_id')),
    )
    .map((o, i) => {
      const d = detail(o);
      const at = new Date(Math.min(Date.now(), Date.parse(o.placedAt) + 4 * DAY)).toISOString();
      const atoz = i % 4 === 1;
      return {
        id: uid(`return_${o.id}`),
        kind: 'amazon_return' as const,
        order_id: o.id,
        order_ref: o.ref,
        provider: o.channel,
        channel_account_id: o.channelAccountId,
        channel_account_name: d.channel_account_name,
        company_id: o.companyId,
        at,
        amount_pence: 0,
        vat_pence: 0,
        skus: orderSkus(o).map((x) => x.sku),
        return_to_stock: false,
        fba: false,
        reason: REASONS[i % REASONS.length] ?? null,
        return_status: i % 3 === 0 ? 'Approved' : 'Completed',
        a_to_z: atoz,
        claim_deadline_estimate: atoz
          ? dayOf(new Date(Date.parse(at) + 2 * DAY).toISOString())
          : null,
      };
    });
}

function returnRows(p: Query): ReturnRow[] {
  const refunds = filtered(p)
    .filter(
      (o) => !p.get('channel_account_id') || o.channelAccountId === p.get('channel_account_id'),
    )
    .filter((o) => o.status === 'refunded' || o.status === 'partly_refunded')
    .flatMap((o) => {
      const d = detail(o);
      return d.refunds.map((r) => ({
        id: r.id,
        kind: 'refund' as const,
        order_id: o.id,
        order_ref: o.ref,
        provider: o.channel,
        channel_account_id: o.channelAccountId,
        channel_account_name: d.channel_account_name,
        company_id: o.companyId,
        at: r.refunded_at,
        amount_pence: r.amount_pence,
        vat_pence: r.vat_pence,
        skus: r.lines.flatMap((l) => (l.sku ? [l.sku] : [])),
        return_to_stock: r.return_to_stock,
        fba: o.flags.includes('fba'),
        reason: null,
        return_status: null,
        a_to_z: null,
        claim_deadline_estimate: null,
      }));
    });
  return [...refunds, ...amazonReturns(p)].sort((a, b) => b.at.localeCompare(a.at));
}

/** Orders whose refund was put back in stock (INV-3), until the page reloads. */
const returned = new Set<string>();

export const ordersHandlers = [
  http.get('*/api/orders', ({ request }) => {
    if (!hasOrdersTab()) return forbidden();
    const p = new URL(request.url).searchParams;
    const base = filtered(p);
    if (p.get('counts') !== 'true') return HttpResponse.json(page(base, p));
    // ADR-096 (3): each view counted with the shared filters and its own rule.
    const count = (rule: Record<string, string>) => {
      const q = new URLSearchParams(p);
      for (const k of ['status', 'ship_by', 'flag', 'any_flag', 'page']) q.delete(k);
      for (const [k, v] of Object.entries(rule)) q.set(k, v);
      q.set('limit', '100');
      return { total: page(base, q).total, capped: false };
    };
    return HttpResponse.json({
      ...page(base, p),
      view_counts: {
        all: count({}),
        awaiting: count({ status: 'awaiting_dispatch' }),
        today: count({ status: 'awaiting_dispatch', ship_by: 'today' }),
        overdue: count({ status: 'awaiting_dispatch', ship_by: 'overdue' }),
        attention: count({ any_flag: 'true' }),
      },
    });
  }),

  http.post('*/api/orders/search', async ({ request }) => {
    if (!hasOrdersTab()) return forbidden();
    const p = new URL(request.url).searchParams;
    const body = (await request.json()) as { buyer_name?: string; buyer_postcode?: string };
    const name = body.buyer_name?.trim().toLowerCase();
    const postcode = body.buyer_postcode?.replace(/\s+/g, '').toUpperCase();
    if (!name && !postcode)
      return HttpResponse.json(
        { code: 'validation_failed', errors: [{ path: 'buyer_name', message: 'required' }] },
        { status: 400 },
      );
    // The vault's blind-index match stands in here; only orders whose details are held match.
    const base = filtered(p).filter((o) => {
      if (customerState(o).state !== 'present') return false;
      const b = orderDetail(o).buyer;
      if (name && !b.name.toLowerCase().includes(name)) return false;
      if (postcode && !b.postcode.replace(/\s+/g, '').toUpperCase().startsWith(postcode))
        return false;
      return true;
    });
    return HttpResponse.json(page(base, p));
  }),

  // ORD-8: no customer details at all, not even masked.
  http.get('*/api/orders/export', ({ request }) => {
    if (!hasOrdersTab()) return forbidden();
    const p = new URL(request.url).searchParams;
    p.set('limit', '100');
    const rows = page(filtered(p), p).items;
    const csv = [
      'order_ref,channel_account,placed_at,status,items,total_gbp,ship_by',
      ...rows.map((r) =>
        [
          r.order_ref,
          r.channel_account_name ?? '',
          r.placed_at,
          r.status,
          r.item_count,
          (r.total_gross_pence / 100).toFixed(2),
          r.ship_by ?? '',
        ].join(','),
      ),
    ].join('\n');
    return new HttpResponse(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="orders.csv"',
      },
    });
  }),

  http.get('*/api/orders/:orderId', ({ params }) => {
    if (!hasOrdersTab()) return forbidden();
    const o = findOrder(String(params.orderId));
    return o ? HttpResponse.json(detail(o)) : notFound();
  }),

  http.post('*/api/orders/:orderId/customer', ({ params }) => {
    if (!hasOrdersTab()) return forbidden();
    const o = findOrder(String(params.orderId));
    if (!o || customerState(o).state !== 'present') return notFound();
    const session = currentSession();
    customerViewLog.push({ user: session.user.name, orderId: o.id, at: new Date().toISOString() });
    const b = orderDetail(o).buyer;
    const body: OrderCustomer = {
      name: b.name,
      address_line1: b.lines[0] ?? null,
      address_line2: b.lines[1] ?? null,
      town: b.town,
      county: null,
      postcode: b.postcode,
      country: b.country,
      phone: b.phone,
      email: o.channel === 'website' ? 'buyer@example.com' : null,
      buyer_username: o.channel === 'ebay' ? 'buyer_example' : null,
      delivery_instructions: null,
    };
    return HttpResponse.json(body);
  }),

  http.put('*/api/orders/:orderId/notes', async ({ params, request }) => {
    if (!hasOrdersTab()) return forbidden();
    const o = findOrder(String(params.orderId));
    if (!o) return notFound();
    const body = (await request.json()) as { notes?: string };
    const text = body.notes?.trim() ?? '';
    const at = new Date().toISOString();
    notes.set(o.id, { notes: text === '' ? null : text, at });
    return HttpResponse.json({ notes: text === '' ? null : text, notes_updated_at: at });
  }),

  http.post('*/api/orders/:orderId/refunds/:refundId/return-to-stock', ({ params }) => {
    if (!hasOrdersTab()) return forbidden();
    const o = findOrder(String(params.orderId));
    const refund = o && detail(o).refunds.find((r) => r.id === params.refundId);
    if (!o || !refund) return notFound();
    // As the server: a refund of money only names no goods.
    if (refund.lines.every((l) => l.quantity === 0))
      return HttpResponse.json(
        {
          type: 'about:blank',
          title: 'Conflict',
          status: 409,
          code: 'conflict',
          detail:
            'The channel’s refund names no goods. If goods came back, add them with a stock adjustment.',
        },
        { status: 409 },
      );
    returned.add(o.id);
    return HttpResponse.json({ return_to_stock: true });
  }),

  http.get('*/api/returns', ({ request }) => {
    if (!hasOrdersTab()) return forbidden();
    const p = new URL(request.url).searchParams;
    const limit = [20, 50, 100].includes(Number(p.get('limit'))) ? Number(p.get('limit')) : 50;
    const pageNo = Math.max(1, Number(p.get('page') ?? 1) || 1);
    const all = returnRows(p);
    return HttpResponse.json({
      items: all.slice((pageNo - 1) * limit, pageNo * limit),
      page: pageNo,
      limit,
      total: all.length,
      totalCapped: false,
    });
  }),

  http.post('*/api/order-groups/:groupId/dismiss', async ({ params, request }) => {
    if (!hasOrdersTab()) return forbidden();
    const body = (await request.json()) as { reason?: string };
    if (!body.reason?.trim())
      return HttpResponse.json(
        { code: 'validation_failed', errors: [{ path: 'reason', message: 'required' }] },
        { status: 400 },
      );
    return dismissGroup(permitted(null), String(params.groupId), body.reason.trim())
      ? new HttpResponse(null, { status: 204 })
      : notFound();
  }),

  http.post('*/api/order-groups/:groupId/members/:orderId/remove', async ({ params, request }) => {
    if (!hasOrdersTab()) return forbidden();
    const body = (await request.json()) as { reason?: string };
    const scope = permitted(null);
    const groupId = String(params.groupId);
    const orderId = String(params.orderId);
    const before = computeGroups(scope).find((g) => g.id === groupId);
    if (!before || !removeFromGroup(scope, groupId, orderId, body.reason?.trim() || 'Ships apart'))
      return notFound();
    const rest = before.memberIds.filter((id) => id !== orderId);
    const now = computeGroups(scope).find((g) => rest.every((id) => g.memberIds.includes(id)));
    const shape = now
      ? groupShape(now, scope)
      : { ...groupShape({ ...before, memberIds: rest }, scope), state: 'closed' as const };
    return HttpResponse.json(shape);
  }),
];
