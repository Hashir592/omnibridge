import { allocateLargestRemainder } from './allocate.ts';
import type { Pence } from './money.ts';

/** C3.4, ORD-9: a label is shared by at most this many orders. */
export const SHIP_TOGETHER_MAX = 20;

/**
 * SHP-9, C3.4: a shared label's cost in equal shares, the remainder pence to the earliest orders,
 * so the shares always add up to the cost (largest remainder, FA-12). `members` are in placed
 * order, earliest first.
 */
export function labelCostShares(cost: bigint, members: number): Pence[] {
  if (!Number.isInteger(members) || members < 1 || members > SHIP_TOGETHER_MAX) {
    throw new RangeError('a label is shared by 1 to 20 orders');
  }
  return allocateLargestRemainder(
    cost,
    Array.from({ length: members }, () => 1n),
  );
}

/** ORD-9, SHP-9: how fast a buyer paid to have an order, in our own words for every channel. */
export const DELIVERY_LEVELS = [
  'economy',
  'standard',
  'expedited',
  'next_day',
  'same_day',
  'scheduled',
] as const;
export type DeliveryLevel = (typeof DELIVERY_LEVELS)[number];

/** What a buyer paid for: the channel's own code, and our level when we know the code. */
export interface DeliveryService {
  readonly code: string;
  readonly level: DeliveryLevel | null;
}

/**
 * A carrier service; `rank` orders services from basic to best (SHP-9: the highest needed), and
 * `level` is the fastest delivery it promises.
 */
export interface CarrierServiceInfo {
  readonly code: string;
  readonly name: string;
  readonly rank: number;
  readonly level: DeliveryLevel;
}

/**
 * The services each carrier offers. Evri has no services endpoint (EVRI-6): standard, with a
 * signature, and next day ("only for certain users"). DPD's come with M13.
 */
export const CARRIER_SERVICES: Readonly<Record<'evri' | 'dpd', readonly CarrierServiceInfo[]>> = {
  evri: [
    { code: 'standard', name: 'Evri Standard', rank: 0, level: 'standard' },
    { code: 'signature', name: 'Evri Signature', rank: 1, level: 'standard' },
    { code: 'next_day', name: 'Evri Next Day', rank: 2, level: 'next_day' },
  ],
  dpd: [],
};

export function isCarrierService(provider: 'evri' | 'dpd', code: string): boolean {
  return CARRIER_SERVICES[provider].some((s) => s.code === code);
}

/**
 * SHIP-4: carrier codes in plain words. The raw code is always shown beside them; an unknown code
 * reads as the general line.
 */
export const CARRIER_ERROR_WORDS: Readonly<Record<string, string>> = {
  'evri.missing_property': 'Evri says a required detail is missing.',
  'evri.invalid_property': 'Evri says a detail is not valid.',
  'evri.delivery_unavailable': 'Evri cannot deliver to this address with this service.',
  'evri.duplicate_client_uid':
    'Evri may already hold this parcel (its answer was lost). Check Evri’s My Shipments before relabelling.',
  'evri.unauthorised': 'Evri needs re-authorising. Ask an admin to paste a new Evri code.',
  'evri.label_not_printable': 'Evri says this label cannot be printed now (it may be delivered).',
  'evri.barcode_unknown': 'Evri does not recognise this barcode.',
  'evri.bad_label_format': 'Evri does not accept the label format setting.',
  'carrier.no_answer':
    'The carrier did not answer in time; it may hold this parcel. Check its account before relabelling.',
  'carrier.unavailable': 'The carrier could not be reached. Nothing was bought; try again.',
  'label.voided': 'This label was voided.',
};

export function carrierErrorWords(code: string): string {
  return CARRIER_ERROR_WORDS[code] ?? 'The carrier refused this label.';
}

// ---- Shipping rules and partial dispatch (SHP-3, SHP-8) -------------------------------------

export type ShippingChannel = 'amazon' | 'ebay' | 'website';

/** SHP-3: every condition given must hold; none given matches every order. */
export interface ShippingRuleConditions {
  /** Any provider name: a rule naming a carrier or Ads matches no order. */
  provider?: string | undefined;
  channel_account_id?: string | undefined;
  company_id?: string | undefined;
  weight_min_g?: number | undefined;
  weight_max_g?: number | undefined;
  item_count_min?: number | undefined;
  item_count_max?: number | undefined;
  /** Upper case, no spaces: letters only name a postcode area ("BT"), with digits a district. */
  postcode_prefixes?: string[] | undefined;
}

export interface ShippingRuleInput {
  id: string;
  name: string;
  enabled: boolean;
  conditions: ShippingRuleConditions;
  carrierAccountId: string;
  serviceCode: string;
}

/** What a rule is matched on. `postcode` is the outward code ("BT7"), null without a buyer. */
export interface ShippingRuleFacts {
  provider: ShippingChannel;
  channelAccountId: string;
  companyId: string;
  weightG: number;
  itemCount: number;
  postcode: string | null;
}

const within = (v: number, min: number | undefined, max: number | undefined) =>
  (min === undefined || v >= min) && (max === undefined || v <= max);

/** "BT" holds every BT district; "IV1" holds IV1 only, never IV12. */
function postcodeIn(prefixes: readonly string[], outward: string | null): boolean {
  if (outward === null) return false;
  const code = outward.replace(/\s+/g, '').toUpperCase();
  const area = /^[A-Z]+/.exec(code)?.[0] ?? '';
  return prefixes.some((p) => (/^[A-Z]+$/.test(p) ? area === p : code === p));
}

/** SHP-3: the first enabled rule whose every condition holds, or null; the user may override. */
export function matchShippingRule<R extends ShippingRuleInput>(
  rules: readonly R[],
  facts: ShippingRuleFacts,
): R | null {
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const c = rule.conditions;
    if (c.provider !== undefined && c.provider !== facts.provider) continue;
    if (c.channel_account_id !== undefined && c.channel_account_id !== facts.channelAccountId) {
      continue;
    }
    if (c.company_id !== undefined && c.company_id !== facts.companyId) continue;
    if (!within(facts.weightG, c.weight_min_g, c.weight_max_g)) continue;
    if (!within(facts.itemCount, c.item_count_min, c.item_count_max)) continue;
    if (c.postcode_prefixes !== undefined && !postcodeIn(c.postcode_prefixes, facts.postcode)) {
      continue;
    }
    return rule;
  }
  return null;
}

/**
 * SHP-8: whether a channel takes a dispatch of some lines now and the rest later. eBay's shipping
 * fulfilment names its line items; the website's shipment call has none; Amazon's shipment
 * confirmation arrives with M18.
 */
export function partialDispatchAllowed(provider: ShippingChannel): boolean {
  return provider === 'ebay';
}
