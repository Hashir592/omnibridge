/**
 * MSW mock of the M12 shipping routes (T-1201, T-1202) for the T-0320 screens. It follows the
 * contract in packages/contract/src/routes/shipping.ts and is built on the mock-up orders, so the
 * order list, order page and desk agree. No carrier is called. Synthetic values only (S3's
 * handoff of 28 Nov 2026): Evri code 0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d, barcode
 * H00YDA0000000614, client UID W18400-1, standard 289 pence ex VAT at 2000 bp.
 *
 * - A label batch settles about a second after it is asked for: created, failed (a carrier error
 *   with its message and code) or refused (a stable reason).
 * - A void is refused once the label is older than the tracking hold (tracking went out).
 * - Label and packing slip PDFs are a few bytes of placeholder; nothing is stored.
 */
import { HttpResponse, http } from 'msw/http';
import type {
  CarrierAccount,
  DeskRow,
  LabelBatch,
  LabelBatchItem,
  LabelOrderRequest,
  OrderShipment,
  ReconcileItem,
  ServiceCost,
  Shipment,
  ShippingRule,
  ShippingSettings,
  TrackingPush,
} from '../auth/api.ts';
import { addCarrierConnection, carrierSeeds, reauthoriseCarrier } from './connections.ts';
import { orders } from './data.ts';
import { orderDetail } from './detail.ts';
import { computeGroups, deliveryService, groupNotes } from './groups.ts';
import { uid } from './ids.ts';
import { channelOn, currentSession } from './session.ts';
import type { OrderRow } from './types.ts';

const MIN = 60_000;
const SETTLE_MS = 1100;
const GRAMS_PER_ITEM = 340;
const EVRI_CODE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SERVICES: Record<'evri' | 'dpd', CarrierAccount['services']> = {
  evri: [
    { code: 'standard', name: 'Evri Standard', rank: 0, level: 'standard' },
    { code: 'signature', name: 'Evri Signature', rank: 1, level: 'standard' },
    { code: 'next_day', name: 'Evri Next Day', rank: 2, level: 'next_day' },
  ],
  dpd: [
    { code: 'next_day', name: 'DPD Next Day', rank: 2, level: 'next_day' },
    { code: 'saturday', name: 'DPD Saturday', rank: 3, level: 'next_day' },
  ],
};

let settings: ShippingSettings;
let rules: ShippingRule[];
let costs: Map<string, ServiceCost[]>;
let batches: Map<
  string,
  {
    batch: LabelBatch;
    at: number;
    requests: Map<string, LabelOrderRequest>;
    group: string[] | null;
  }
>;
let shipments: Map<string, Shipment>;
let reconcile: ReconcileItem[];
let resent: Map<string, TrackingPush>;
let counter = 0;

export function resetShippingMock(): void {
  // One labelled order whose buyer changed the address after the label (ADR-081 flag).
  const changed = orders.find((o) => o.status === 'label_created' && !o.flags.includes('fba'));
  if (changed && !changed.flags.includes('address_changed_after_label'))
    changed.flags = [...changed.flags, 'address_changed_after_label'];
  settings = {
    auto_dispatch_on_label: true,
    label_format: 'THERMAL',
    packaging_allowance_g: 150,
    // SHP-6: off by default (T-1203, ADR-091); the button shows only once an admin turns it on.
    packing_slip_enabled: false,
    tracking_hold_minutes: 30,
  };
  rules = [
    {
      id: uid('rule:heavy'),
      name: 'Heavy parcels go DPD',
      enabled: true,
      conditions: { weight_min_g: 2000 },
      carrier_account_id: 'car_dpd',
      service_code: 'next_day',
    },
    {
      id: uid('rule:highlands'),
      name: 'Scottish Highlands by Evri Standard',
      enabled: true,
      conditions: { postcode_prefixes: ['IV', 'KW', 'HS'] },
      carrier_account_id: 'car_evri',
      service_code: 'standard',
    },
    {
      id: uid('rule:ebay'),
      name: 'eBay orders by Evri Next Day',
      enabled: false,
      conditions: { provider: 'ebay' },
      carrier_account_id: 'car_evri',
      service_code: 'next_day',
    },
    {
      id: uid('rule:default'),
      name: 'Everything else by Evri Standard',
      enabled: true,
      conditions: {},
      carrier_account_id: 'car_evri',
      service_code: 'standard',
    },
  ];
  costs = new Map([
    [
      'car_evri',
      [
        { service_code: 'standard', cost_pence: 289, vat_rate_bp: 2000 },
        { service_code: 'next_day', cost_pence: 449, vat_rate_bp: 2000 },
      ],
    ],
  ]);
  batches = new Map();
  shipments = new Map();
  seedShipments();
  resent = new Map();
  reconcile = [
    {
      parcel_id: uid('parcel:unknown'),
      shipment_id: uid('shipment:unknown'),
      carrier_account_id: 'car_evri',
      barcode: null,
      client_uid: 'W18400-1',
      reason: 'unknown',
      since: new Date(Date.now() - 50 * MIN).toISOString(),
      order_refs: ['W18400'],
    },
  ];
}
resetShippingMock();

/**
 * ADR-096 (1): the labels behind the seed orders that already have one, so the order page lists
 * them. A label made 10 minutes ago can still be voided (tracking is held 30 minutes); older ones
 * answer `tracking_sent`. The first dispatched order also has an earlier label that was voided.
 */
function seedShipments(): void {
  const labelled = orders.filter(
    (o) => o.shipping && ['label_created', 'dispatched', 'delivered'].includes(o.status),
  );
  let voidedOne = false;
  labelled.forEach((o, i) => {
    const dpd = o.shipping?.carrier === 'DPD';
    const code = o.shipping?.service.toLowerCase().replace(/\s+/g, '_') ?? 'standard';
    const at =
      o.status === 'label_created' ? Date.now() - 10 * MIN : Date.parse(o.placedAt) + 6 * 60 * MIN;
    const add = (n: number, created: number, voidedAt: number | null) => {
      const tracking = `H00YDA${String(900_000 + i * 10 + n).padStart(10, '0')}`;
      const id = uid(`shipment:seed:${o.id}:${String(n)}`);
      shipments.set(id, {
        id,
        carrier_account_id: dpd ? 'car_dpd' : 'car_evri',
        provider: dpd ? 'dpd' : 'evri',
        service_code: code,
        status: voidedAt === null ? 'created' : 'voided',
        tracking_number: tracking,
        parcels: [
          {
            parcel_no: 1,
            weight_g: 600,
            state: voidedAt === null ? 'created' : 'voided',
            barcode: tracking,
            error: null,
          },
        ],
        orders: [{ order_id: o.id, order_ref: o.ref, cost_share_pence: dpd ? 699 : 289 }],
        cost_pence: dpd ? 699 : 289,
        vat_rate_bp: 2000,
        label_stored: voidedAt === null,
        created_at: new Date(created).toISOString(),
        voided_at: voidedAt === null ? null : new Date(voidedAt).toISOString(),
      });
    };
    if (!voidedOne && o.status === 'dispatched') {
      voidedOne = true;
      add(0, at - 90 * MIN, at - 80 * MIN);
    }
    add(1, at, null);
  });
}

/** ADR-096 (1): the labels on one order, newest first, voided ones included. */
export function shipmentsOf(orderId: string): OrderShipment[] {
  return [...shipments.values()]
    .filter((s) => s.orders.some((o) => o.order_id === orderId))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((s) => ({
      id: s.id,
      status: s.status,
      tracking_number: s.tracking_number,
      provider: s.provider,
      service_code: s.service_code,
      created_at: s.created_at,
    }));
}

const forbidden = () => HttpResponse.json({ code: 'forbidden' }, { status: 403 });
const notFound = () => HttpResponse.json({ code: 'not_found' }, { status: 404 });
const problem = (status: number, code: string, detail?: string) =>
  HttpResponse.json({ code, ...(detail ? { detail } : {}) }, { status });
const pdf = (name: string) =>
  new HttpResponse('%PDF-1.4\n% OmniBridge mock label (no real carrier)\n%%EOF\n', {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${name}"`,
    },
  });

const hasShipping = () => currentSession().tabs.includes('shipping');
const isAdmin = () => currentSession().user.isAdmin;

function permitted(companyId: string | null): OrderRow[] {
  const allowed = new Set(currentSession().companies.map((c) => c.id));
  return orders.filter(
    (o) =>
      allowed.has(o.companyId) && channelOn(o.channel) && (!companyId || o.companyId === companyId),
  );
}

function carriers(): CarrierAccount[] {
  return carrierSeeds().map((c) => ({
    id: c.id,
    provider: c.provider as 'evri' | 'dpd',
    display_name: c.display_name,
    company_id: c.company_id,
    status: c.status,
    services: SERVICES[c.provider as 'evri' | 'dpd'],
  }));
}

const weightOf = (o: OrderRow) => o.itemCount * GRAMS_PER_ITEM + settings.packaging_allowance_g;
const outward = (o: OrderRow) => (o.shipToMasked.split(', ')[1] ?? '').toUpperCase();

/** SHP-3: the first enabled rule whose conditions all match. */
function suggestionFor(o: OrderRow): DeskRow['suggestion'] {
  const w = weightOf(o);
  const rule = rules.find((r) => {
    if (!r.enabled) return false;
    const c = r.conditions;
    if (c.provider && c.provider !== o.channel) return false;
    if (c.channel_account_id && c.channel_account_id !== o.channelAccountId) return false;
    if (c.company_id && c.company_id !== o.companyId) return false;
    if (c.weight_min_g !== undefined && w < c.weight_min_g) return false;
    if (c.weight_max_g !== undefined && w > c.weight_max_g) return false;
    if (c.item_count_min !== undefined && o.itemCount < c.item_count_min) return false;
    if (c.item_count_max !== undefined && o.itemCount > c.item_count_max) return false;
    if (c.postcode_prefixes?.length && !c.postcode_prefixes.some((p) => outward(o).startsWith(p)))
      return false;
    return true;
  });
  return rule
    ? {
        carrier_account_id: rule.carrier_account_id,
        service_code: rule.service_code,
        rule_id: rule.id,
        rule_name: rule.name,
      }
    : null;
}

const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' });
const dayOf = (ms: number) => londonDay.format(new Date(ms));

function deskRows(p: URLSearchParams): DeskRow[] {
  const scope = permitted(p.get('company_id'));
  const groups = computeGroups(scope);
  const now = Date.now();
  const today = dayOf(now);
  const tomorrow = dayOf(now + 24 * 60 * MIN);
  const shipBy = p.get('ship_by');
  const account = p.get('channel_account_id');
  return scope
    .filter((o) => o.status === 'awaiting_dispatch' && !o.flags.includes('fba'))
    .filter((o) => !account || o.channelAccountId === account)
    .filter((o) => {
      const due = Date.parse(o.shipBy);
      if (shipBy === 'overdue') return due < now;
      if (shipBy === 'today') return due >= now && dayOf(due) === today;
      if (shipBy === 'tomorrow') return dayOf(due) === tomorrow;
      return true;
    })
    .sort((a, b) => a.shipBy.localeCompare(b.shipBy))
    .map((o) => {
      const g = groups.find((x) => x.memberIds.includes(o.id));
      const [name, postcode] = o.shipToMasked.split(', ');
      return {
        order_id: o.id,
        order_ref: o.ref,
        provider: o.channel,
        channel_account_id: o.channelAccountId,
        company_id: o.companyId,
        placed_at: o.placedAt,
        ship_by: o.shipBy,
        delivery_service: deliveryService(o),
        item_count: o.itemCount,
        total_gross_pence: o.totalPence,
        flags: o.flags,
        buyer: { name: name ?? null, postcode: postcode ?? null },
        group: g
          ? {
              id: g.id,
              size: g.memberIds.length,
              position: g.memberIds.indexOf(o.id) + 1,
              hidden: 0,
              ...groupNotes(g, orders),
            }
          : null,
        same_buyer_dispatched: null,
        default_weight_g: weightOf(o),
        suggestion: suggestionFor(o),
        partial_dispatch: o.channel === 'ebay' && o.itemCount > 1,
        // ADR-096 (2): the same line ids as the order page, so a partial dispatch names them.
        lines: orderDetail(o).lines.map((l, i) => ({
          id: uid(`${o.id}:line:${String(i)}`),
          sku: l.mapped ? l.sku : l.externalSku,
          title: l.title,
          quantity: l.qty,
        })),
      };
    });
}

/** Groups adjacent on the page, earliest ship-by first, as the server sorts them. */
function groupAdjacent(rows: DeskRow[]): DeskRow[] {
  const out: DeskRow[] = [];
  const done = new Set<string>();
  for (const r of rows) {
    if (done.has(r.order_id)) continue;
    if (!r.group) {
      out.push(r);
      continue;
    }
    const members = rows.filter((x) => x.group?.id === r.group?.id);
    for (const m of members) {
      out.push(m);
      done.add(m.order_id);
    }
  }
  return out;
}

const nextTracking = () => {
  counter += 1;
  return `H00YDA${String(614 + counter * 7).padStart(10, '0')}`;
};

function serviceRank(carrierId: string, code: string): number | null {
  const c = carriers().find((x) => x.id === carrierId);
  return c?.services.find((s) => s.code === code)?.rank ?? null;
}

/** What one order's request turns into once the batch settles. */
function settle(
  o: OrderRow | undefined,
  req: LabelOrderRequest,
  item: LabelBatchItem,
): LabelBatchItem {
  const refuse = (refusal: LabelBatchItem['refusal']) => ({
    ...item,
    state: 'refused' as const,
    refusal,
  });
  if (!o || o.status !== 'awaiting_dispatch') return refuse('not_awaiting_dispatch');
  if (o.flags.includes('address_changed_after_label')) return refuse('address_changed_after_label');
  if (o.flags.includes('address_shortened') && !req.confirm_shortened)
    return refuse('address_not_confirmed');
  const carrier = carriers().find((c) => c.id === req.carrier_account_id);
  if (!carrier) return refuse('unknown_service');
  if (carrier.status === 'needs_reauth') return refuse('carrier_needs_reauth');
  if (serviceRank(carrier.id, req.service_code) === null) return refuse('unknown_service');
  if (req.line_ids && o.channel !== 'ebay') return refuse('partial_not_allowed');
  if (carrier.status === 'error')
    return {
      ...item,
      state: 'failed',
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'The carrier did not answer. Nothing was bought; try again in a few minutes.',
        fields: [],
      },
    };
  if (req.parcels.some((p) => p.weight_g > 30_000))
    return {
      ...item,
      state: 'failed',
      error: {
        code: 'E1022',
        message: 'A parcel is over the 30 kg limit for this service.',
        fields: ['parcels.weight'],
      },
    };
  return { ...item, state: 'created' };
}

function buy(orderIds: string[], req: LabelOrderRequest): Shipment {
  const carrier = carriers().find((c) => c.id === req.carrier_account_id);
  const tracking = nextTracking();
  const cost = costs.get(req.carrier_account_id)?.find((c) => c.service_code === req.service_code);
  const id = uid(`shipment:${tracking}`);
  const share = cost ? Math.floor(cost.cost_pence / orderIds.length) : null;
  const shipment: Shipment = {
    id,
    carrier_account_id: req.carrier_account_id,
    provider: carrier?.provider ?? 'evri',
    service_code: req.service_code,
    status: 'created',
    tracking_number: tracking,
    parcels: req.parcels.map((p, i) => ({
      parcel_no: i + 1,
      weight_g: p.weight_g,
      state: 'created',
      barcode: i === 0 ? tracking : `${tracking}-${String(i + 1)}`,
      error: null,
    })),
    orders: orderIds.map((oid, i) => ({
      order_id: oid,
      order_ref: orders.find((o) => o.id === oid)?.ref ?? null,
      cost_share_pence:
        share === null || !cost
          ? null
          : i === 0
            ? cost.cost_pence - share * (orderIds.length - 1)
            : share,
    })),
    cost_pence: cost?.cost_pence ?? null,
    vat_rate_bp: cost?.vat_rate_bp ?? null,
    label_stored: true,
    created_at: new Date().toISOString(),
    voided_at: null,
  };
  shipments.set(id, shipment);
  const service =
    carrier?.services.find((s) => s.code === req.service_code)?.name ?? req.service_code;
  for (const oid of orderIds) {
    const o = orders.find((x) => x.id === oid);
    if (!o) continue;
    o.status = settings.auto_dispatch_on_label ? 'dispatched' : 'label_created';
    o.shipping = {
      carrier: carrier?.provider === 'dpd' ? 'DPD' : 'Evri',
      service: service.replace(/^(Evri|DPD) /, ''),
    };
    o.tracking = 'pending';
  }
  return shipment;
}

/** The batch as it stands now: queued, then settled after SETTLE_MS. */
function current(id: string): LabelBatch | null {
  const b = batches.get(id);
  if (!b) return null;
  if (b.batch.done || Date.now() - b.at < SETTLE_MS) {
    if (!b.batch.done)
      b.batch = { ...b.batch, items: b.batch.items.map((i) => ({ ...i, state: 'creating' })) };
    return b.batch;
  }
  if (b.group) {
    // Ship together: one label for every member, or nothing.
    const first = b.batch.items[0];
    const req = first ? b.requests.get(first.order_id) : undefined;
    const settled = b.batch.items.map((i) =>
      settle(
        orders.find((o) => o.id === i.order_id),
        req ?? (undefined as never),
        i,
      ),
    );
    const ok = req && settled.every((s) => s.state === 'created');
    const shipment = ok ? buy(b.group, req) : null;
    b.batch = {
      ...b.batch,
      done: true,
      items: settled.map((s) =>
        shipment
          ? { ...s, shipment_id: shipment.id, tracking_number: shipment.tracking_number }
          : s.state === 'created'
            ? {
                ...s,
                state: 'failed',
                error: {
                  code: 'GROUP',
                  message:
                    'Another order in this parcel could not be labelled, so nothing was bought.',
                  fields: [],
                },
              }
            : s,
      ),
    };
    return b.batch;
  }
  b.batch = {
    ...b.batch,
    done: true,
    items: b.batch.items.map((i) => {
      const req = b.requests.get(i.order_id);
      const s = settle(
        orders.find((o) => o.id === i.order_id),
        req ?? (undefined as never),
        i,
      );
      if (s.state !== 'created' || !req) return s;
      const shipment = buy([i.order_id], req);
      return { ...s, shipment_id: shipment.id, tracking_number: shipment.tracking_number };
    }),
  };
  return b.batch;
}

function newBatch(requests: LabelOrderRequest[], group: string[] | null): LabelBatch {
  const id = uid(`batch:${String(Date.now())}:${String(Math.random())}`);
  const batch: LabelBatch = {
    id,
    created_at: new Date().toISOString(),
    done: false,
    items: requests.map((r) => ({
      order_id: r.order_id,
      order_ref: orders.find((o) => o.id === r.order_id)?.ref ?? '',
      shipment_id: null,
      state: 'queued',
      tracking_number: null,
      refusal: null,
      error: null,
    })),
  };
  batches.set(id, {
    batch,
    at: Date.now(),
    requests: new Map(requests.map((r) => [r.order_id, r])),
    group,
  });
  return batch;
}

/** TRK-3: the pushes behind an order's tracking state (one per channel account). */
function pushesFor(o: OrderRow): TrackingPush[] {
  if (o.tracking === 'none' || o.flags.includes('fba')) return [];
  const id = uid(`push:${o.id}`);
  const again = resent.get(id);
  if (again) return [again];
  const base = Date.parse(o.placedAt) + 4 * 60 * MIN;
  const at = (ms: number) => new Date(ms).toISOString();
  const state = (
    { pending: 'pending', pushed: 'sent', confirmed: 'confirmed', not_confirmed: 'failed' } as const
  )[o.tracking];
  return [
    {
      id,
      order_id: o.id,
      channel_account_id: o.channelAccountId,
      state,
      tracking_number: `H00YDA${o.id.replace(/\D/g, '').padStart(10, '0')}`,
      attempts: state === 'failed' ? 6 : state === 'pending' ? 0 : 1,
      last_error:
        state === 'failed'
          ? { code: o.channel === 'ebay' ? '25002' : 'HTTP_502', at: at(base + 90 * MIN) }
          : null,
      next_attempt_at: state === 'failed' || state === 'pending' ? at(Date.now() + 25 * MIN) : null,
      confirmed_at: state === 'confirmed' ? at(base + 15 * MIN) : null,
    },
  ];
}

const page = <T>(all: T[], p: URLSearchParams) => {
  const limit = [20, 50, 100].includes(Number(p.get('limit'))) ? Number(p.get('limit')) : 50;
  const pageNo = Math.max(1, Number(p.get('page') ?? 1) || 1);
  return {
    items: all.slice((pageNo - 1) * limit, pageNo * limit),
    page: pageNo,
    limit,
    total: all.length,
    totalCapped: false,
  };
};

export const shippingHandlers = [
  http.get('*/api/shipping/carriers', () =>
    hasShipping() ? HttpResponse.json({ items: carriers() }) : forbidden(),
  ),

  http.get('*/api/shipping/settings', () =>
    hasShipping() ? HttpResponse.json(settings) : forbidden(),
  ),
  http.put('*/api/shipping/settings', async ({ request }) => {
    if (!hasShipping() || !isAdmin()) return forbidden();
    settings = (await request.json()) as ShippingSettings;
    return HttpResponse.json(settings);
  }),

  http.get('*/api/shipping/rules', () =>
    hasShipping() ? HttpResponse.json({ items: rules }) : forbidden(),
  ),
  http.put('*/api/shipping/rules', async ({ request }) => {
    if (!hasShipping() || !isAdmin()) return forbidden();
    const body = (await request.json()) as {
      items: Array<Omit<ShippingRule, 'id'> & { id?: string }>;
    };
    rules = body.items.map((r, i) => ({
      ...r,
      id: r.id ?? uid(`rule:new:${String(Date.now())}:${String(i)}`),
    }));
    return HttpResponse.json({ items: rules });
  }),

  http.get('*/api/shipping/desk', ({ request }) => {
    if (!hasShipping()) return forbidden();
    const p = new URL(request.url).searchParams;
    // ADR-096 (3): each pill counted with the other filters.
    const count = (shipBy: string | null) => {
      const q = new URLSearchParams(p);
      if (shipBy === null) q.delete('ship_by');
      else q.set('ship_by', shipBy);
      return { total: deskRows(q).length, capped: false };
    };
    return HttpResponse.json({
      ...page(groupAdjacent(deskRows(p)), p),
      counts: {
        all: count(null),
        overdue: count('overdue'),
        today: count('today'),
        tomorrow: count('tomorrow'),
      },
    });
  }),

  http.post('*/api/shipping/labels/print', async ({ request }) => {
    if (!hasShipping()) return forbidden();
    const body = (await request.json()) as { shipment_ids: string[] };
    if (!body.shipment_ids.every((id) => shipments.has(id))) return notFound();
    return pdf('labels.pdf');
  }),

  http.post('*/api/shipping/labels', async ({ request }) => {
    if (!hasShipping()) return forbidden();
    const body = (await request.json()) as { orders: LabelOrderRequest[] };
    return HttpResponse.json(newBatch(body.orders, null), { status: 202 });
  }),

  http.post('*/api/shipping/ship-together', async ({ request }) => {
    if (!hasShipping()) return forbidden();
    const b = (await request.json()) as {
      group_id: string;
      order_ids: string[];
      carrier_account_id: string;
      service_code: string;
      parcels: Array<{ weight_g: number }>;
      confirm_shortened?: boolean;
    };
    const changed = b.order_ids
      .map((id) => orders.find((o) => o.id === id))
      .find((o) => !o || o.status !== 'awaiting_dispatch');
    if (changed)
      return problem(
        409,
        'order_changed',
        `${changed.ref} changed since the desk loaded. Nothing was bought.`,
      );
    const req = (order_id: string): LabelOrderRequest => ({
      order_id,
      carrier_account_id: b.carrier_account_id,
      service_code: b.service_code,
      parcels: b.parcels,
      ...(b.confirm_shortened === undefined ? {} : { confirm_shortened: b.confirm_shortened }),
    });
    return HttpResponse.json(newBatch(b.order_ids.map(req), b.order_ids), { status: 202 });
  }),

  http.get('*/api/shipping/batches/:batchId', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const b = current(String(params.batchId));
    return b ? HttpResponse.json(b) : notFound();
  }),

  http.get('*/api/shipping/shipments/:shipmentId', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const s = shipments.get(String(params.shipmentId));
    return s ? HttpResponse.json(s) : notFound();
  }),

  http.post('*/api/shipping/shipments/:shipmentId/reprint', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const s = shipments.get(String(params.shipmentId));
    if (!s) return notFound();
    if (s.status === 'voided') return problem(409, 'voided', 'This label was voided.');
    return pdf(`label-${s.tracking_number ?? 'shipment'}.pdf`);
  }),

  http.post('*/api/shipping/shipments/:shipmentId/void', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const s = shipments.get(String(params.shipmentId));
    if (!s) return notFound();
    if (s.status === 'voided') return HttpResponse.json(s);
    // Tracking goes out once the hold has passed; after that the label cannot be voided here.
    if (Date.now() - Date.parse(s.created_at) > settings.tracking_hold_minutes * MIN)
      return problem(409, 'tracking_sent');
    const voided: Shipment = {
      ...s,
      status: 'voided',
      voided_at: new Date().toISOString(),
      parcels: s.parcels.map((p) => ({ ...p, state: 'voided' })),
    };
    shipments.set(s.id, voided);
    for (const so of s.orders) {
      const o = orders.find((x) => x.id === so.order_id);
      if (!o) continue;
      o.status = 'awaiting_dispatch';
      o.shipping = null;
      o.tracking = 'none';
    }
    for (const p of voided.parcels)
      reconcile.unshift({
        parcel_id: uid(`parcel:${s.id}:${String(p.parcel_no)}`),
        shipment_id: s.id,
        carrier_account_id: s.carrier_account_id,
        barcode: p.barcode,
        client_uid: `${s.orders[0]?.order_ref ?? 'ORDER'}-${String(p.parcel_no)}`,
        reason: 'voided',
        since: voided.voided_at ?? new Date().toISOString(),
        order_refs: s.orders.flatMap((o) => (o.order_ref ? [o.order_ref] : [])),
      });
    return HttpResponse.json(voided);
  }),

  http.get('*/api/shipping/reconcile', ({ request }) => {
    if (!hasShipping()) return forbidden();
    return HttpResponse.json(page(reconcile, new URL(request.url).searchParams));
  }),
  http.post('*/api/shipping/reconcile/:parcelId/done', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const before = reconcile.length;
    reconcile = reconcile.filter((r) => r.parcel_id !== String(params.parcelId));
    return before === reconcile.length ? notFound() : new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/orders/:orderId/address-check', ({ params }) => {
    if (!hasShipping()) return forbidden();
    const o = permitted(null).find((x) => x.id === String(params.orderId));
    if (!o) return notFound();
    o.flags = o.flags.filter((f) => f !== 'address_changed_after_label');
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/shipping/packing-slips', () => {
    if (!hasShipping()) return forbidden();
    return settings.packing_slip_enabled ? pdf('packing-slips.pdf') : notFound();
  }),

  http.get('*/api/orders/:orderId/tracking', ({ params }) => {
    if (!hasShipping() && !currentSession().tabs.includes('orders')) return forbidden();
    const o = permitted(null).find((x) => x.id === String(params.orderId));
    return o ? HttpResponse.json({ items: pushesFor(o) }) : notFound();
  }),
  http.post('*/api/shipping/tracking/:pushId/resend', ({ params }) => {
    if (!hasShipping() || !isAdmin()) return forbidden();
    const o = permitted(null).find((x) => uid(`push:${x.id}`) === String(params.pushId));
    const push = o ? pushesFor(o)[0] : undefined;
    if (!o || !push) return notFound();
    const again: TrackingPush = {
      ...push,
      state: 'pending',
      next_attempt_at: new Date().toISOString(),
    };
    resent.set(push.id, again);
    return HttpResponse.json(again);
  }),

  // Carrier setup (Connections, admins).
  http.get('*/api/connections/evri/authorise-url', () =>
    isAdmin()
      ? HttpResponse.json({ url: 'https://evri.example/authorise?client=omnibridge-mock' })
      : forbidden(),
  ),
  http.post('*/api/connections/evri', async ({ request }) => {
    if (!isAdmin()) return forbidden();
    const b = (await request.json()) as {
      company_id: string;
      display_name: string;
      auth_code: string;
    };
    if (!EVRI_CODE.test(b.auth_code.trim()))
      return HttpResponse.json(
        { code: 'validation_failed', errors: [{ path: 'auth_code', message: 'invalid' }] },
        { status: 400 },
      );
    if (b.auth_code.trim() !== '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d')
      return problem(
        422,
        'code_rejected',
        'Evri did not accept this code. It works once, within 72 hours.',
      );
    const c = addCarrierConnection({
      id: uid(`evri:${String(Date.now())}`),
      provider: 'evri',
      display_name: b.display_name.trim(),
      company_id: b.company_id,
    });
    return HttpResponse.json(c, { status: 201 });
  }),
  http.post('*/api/connections/:accountId/evri/reauthorise', async ({ params, request }) => {
    if (!isAdmin()) return forbidden();
    const b = (await request.json()) as { auth_code: string };
    if (b.auth_code.trim() !== '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d')
      return problem(
        422,
        'code_rejected',
        'Evri did not accept this code. It works once, within 72 hours.',
      );
    const c = reauthoriseCarrier(String(params.accountId));
    return c ? HttpResponse.json(c) : notFound();
  }),
  http.get('*/api/connections/:accountId/service-costs', ({ params }) => {
    if (!isAdmin()) return forbidden();
    return HttpResponse.json({ items: costs.get(String(params.accountId)) ?? [] });
  }),
  http.put('*/api/connections/:accountId/service-costs', async ({ params, request }) => {
    if (!isAdmin()) return forbidden();
    const b = (await request.json()) as { items: ServiceCost[] };
    costs.set(String(params.accountId), b.items);
    return HttpResponse.json({ items: b.items });
  }),
];
