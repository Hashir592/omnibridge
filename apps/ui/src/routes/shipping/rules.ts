import type {
  CarrierAccount,
  DeliveryLevel,
  DeskRow,
  LabelBatchItem,
  LabelFormat,
  LabelRefusal,
  ShippingRule,
} from '../../auth/api.ts';

/*
 * The shipping desk's rules (T-0320), apart from the screens so they are tested on their own:
 * the carrier and service a row starts with (SHP-3), how a weight splits into parcels (SHP-2),
 * the Ship together defaults (SHP-9, C3.4) and every refusal and state in plain words.
 */

/** One carrier account and service, as a select option's value. */
export interface Choice {
  carrierId: string;
  serviceCode: string;
}

export const choiceKey = (c: Choice) => `${c.carrierId}|${c.serviceCode}`;
export function parseChoice(key: string): Choice {
  const [carrierId = '', serviceCode = ''] = key.split('|');
  return { carrierId, serviceCode };
}

/** A carrier account can be asked for labels unless it needs re-authorising, is paused or gone. */
export const usable = (c: CarrierAccount) => c.status === 'active' || c.status === 'error';

/** Every service of every carrier account, for the service select; unusable ones are disabled. */
export function serviceOptions(carriers: readonly CarrierAccount[]) {
  return carriers.flatMap((c) =>
    c.services.map((s) => ({
      value: choiceKey({ carrierId: c.id, serviceCode: s.code }),
      label: `${s.name} · ${c.display_name}`,
      disabled: !usable(c),
      note:
        c.status === 'needs_reauth'
          ? 'needs re-authorising'
          : c.status === 'paused'
            ? 'paused'
            : c.status === 'disconnected'
              ? 'disconnected'
              : c.status === 'error'
                ? 'last call failed'
                : undefined,
    })),
  );
}

/**
 * SHP-3: the rule's suggestion when its account can ship now; otherwise the first active
 * account's first service. Null when no carrier account can ship at all.
 */
function ruleChoice(row: DeskRow, carriers: readonly CarrierAccount[]): Choice | null {
  const s = row.suggestion;
  if (s) {
    const c = carriers.find((x) => x.id === s.carrier_account_id);
    if (c && usable(c) && c.services.some((x) => x.code === s.service_code))
      return { carrierId: s.carrier_account_id, serviceCode: s.service_code };
  }
  const first =
    carriers.find((c) => c.status === 'active' && c.services.length > 0) ??
    carriers.find((c) => usable(c) && c.services.length > 0);
  const service = first?.services[0];
  return first && service ? { carrierId: first.id, serviceCode: service.code } : null;
}

/** Whether the user's choice is the rule's own (SHP-3 always shows the rule and allows override). */
export function isSuggested(row: DeskRow, choice: Choice | null): boolean {
  const s = row.suggestion;
  return (
    !!s &&
    !!choice &&
    s.carrier_account_id === choice.carrierId &&
    s.service_code === choice.serviceCode
  );
}

/** SHP-2: a total weight split over `count` parcels, in whole grams, every parcel at least 1 g. */
export function splitParcels(totalGrams: number, count: number): Array<{ weight_g: number }> {
  const n = Math.max(1, Math.min(20, Math.trunc(count)));
  const total = Math.max(n, Math.round(totalGrams));
  const each = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => ({
    weight_g: i === 0 ? total - each * (n - 1) : each,
  }));
}

/** How fast each delivery level is. A booked day (`scheduled`) is no speed, so it asks for nothing. */
const SPEED: Partial<Record<DeliveryLevel, number>> = {
  economy: 0,
  standard: 1,
  expedited: 2,
  next_day: 3,
  same_day: 4,
};
const speedOf = (level: DeliveryLevel | null | undefined) =>
  (level ? SPEED[level] : undefined) ?? -1;

/** SHP-9: one packaging allowance for the whole parcel. */
export function shipTogetherDefaults(
  members: readonly DeskRow[],
  carriers: readonly CarrierAccount[],
  packagingAllowanceG: number,
) {
  const grams =
    members.reduce((sum, m) => sum + Math.max(0, m.default_weight_g - packagingAllowanceG), 0) +
    packagingAllowanceG;
  return { grams, ...serviceDefaults(members, carriers) };
}

export function startingChoice(row: DeskRow, carriers: readonly CarrierAccount[]): Choice | null {
  return paidSpeed(row) < 0 ? ruleChoice(row, carriers) : serviceDefaults([row], carriers).choice;
}

/** Only a paid speed above standard can lift the client's rule (ADR-123). */
function paidSpeed(row: DeskRow) {
  const speed = speedOf(row.delivery_service?.level);
  return speed > speedOf('standard') ? speed : -1;
}

/** Start with the highest-ranked rule, then prefer a sufficient service on that account. */
function serviceDefaults(members: readonly DeskRow[], carriers: readonly CarrierAccount[]) {
  const offers = carriers.filter(usable).flatMap((c) =>
    c.services.map((s) => ({
      choice: { carrierId: c.id, serviceCode: s.code },
      rank: s.rank,
      speed: speedOf(s.level),
      failing: c.status !== 'active',
    })),
  );
  type Offer = (typeof offers)[number];
  let best: Offer | undefined;
  for (const m of members) {
    const c = ruleChoice(m, carriers);
    const offer = c ? offers.find((o) => choiceKey(o.choice) === choiceKey(c)) : undefined;
    if (offer && (!best || offer.rank > best.rank)) best = offer;
  }
  const needed = Math.max(-1, ...members.map(paidSpeed));
  if (best && best.speed < needed) {
    const { carrierId } = best.choice;
    const other = (o: Offer) => Number(o.choice.carrierId !== carrierId);
    const near = (a: Offer, b: Offer) =>
      other(a) - other(b) || Number(a.failing) - Number(b.failing) || a.rank - b.rank;
    const enough = offers.filter((o) => o.speed >= needed).sort(near);
    const [fastest] = [...offers].sort((a, b) => b.speed - a.speed || near(a, b));
    // Nothing is fast enough: the fastest, but never in place of one as fast that a rule asked for.
    best = enough[0] ?? (fastest && fastest.speed > best.speed ? fastest : best);
  }
  return {
    choice: best?.choice ?? null,
    neededRank: best?.rank ?? null,
    tooSlow: best !== undefined && best.speed < needed,
  };
}

/** Explain an automatic upgrade or shortfall even if the user then overrides it. */
export function serviceNote(
  row: DeskRow,
  carriers: readonly CarrierAccount[],
  selected: string | null,
) {
  if (!selected) return null;
  if (paidSpeed(row) < 0) {
    if (!row.suggestion) return null;
    const start = ruleChoice(row, carriers);
    return start && !isSuggested(row, start) && choiceKey(start) === selected
      ? 'The service in your rule is unavailable.'
      : null;
  }
  const { choice, tooSlow } = serviceDefaults([row], carriers);
  if (!choice) return null;
  const changed = choiceKey(choice) !== selected;
  const rule = row.suggestion;
  const level = row.delivery_service?.level;
  const speed =
    level === 'next_day' ? 'next day' : level === 'same_day' ? 'same day' : 'expedited delivery';
  const paid = `Buyer paid for ${speed}.`;
  const suffix = changed ? ' Changed by you.' : '';
  if (tooSlow) return `${paid} No available service is fast enough.${suffix}`;
  if (isSuggested(row, choice)) return null;
  const suggested = carriers
    .find((c) => c.id === rule?.carrier_account_id)
    ?.services.find((s) => s.code === rule?.service_code);
  return suggested ? `${paid} Your rule suggests ${suggested.name}.${suffix}` : paid + suffix;
}

/** A label refusal in plain words (a stable code from the server). */
export const REFUSAL: Record<LabelRefusal, string> = {
  not_awaiting_dispatch: 'This order is no longer awaiting dispatch.',
  already_labelled: 'This order already has a label.',
  address_not_confirmed:
    'The address was shortened for the carrier. Tick that you checked it first.',
  address_changed_after_label:
    'The buyer’s address changed after a label was printed. Check it on the order first.',
  no_buyer_details: 'The customer details for this order are no longer held.',
  carrier_needs_reauth: 'The carrier account needs re-authorising in Connections.',
  unknown_service: 'This carrier account does not offer that service.',
  partial_not_allowed: 'Part of an order can only be sent on its own for eBay orders.',
};

/** One batch item in plain words: the line under its order ref. */
export function itemText(i: LabelBatchItem): string {
  switch (i.state) {
    case 'queued':
      return 'Waiting its turn';
    case 'creating':
      return 'Asking the carrier';
    case 'created':
      return i.tracking_number ? `Tracking ${i.tracking_number}` : 'Label created';
    case 'refused':
      return i.refusal ? REFUSAL[i.refusal] : 'Not sent to the carrier.';
    case 'failed':
      return i.error
        ? `${i.error.message} (carrier code ${i.error.code})`
        : 'The carrier did not create this label.';
  }
}

/** SHP-5 / ADR-089: void is refused once tracking went to the channel. */
export const TRACKING_SENT =
  'Tracking was already sent to the channel, so this label can no longer be voided here.';

export const LABEL_FORMAT: Record<LabelFormat, string> = {
  THERMAL: 'Thermal 4 × 6 in',
  DEFAULT: 'A4, one label',
  TWO_PER_PAGE: 'A4, two labels a page',
  LARGE_SINGLE: 'Large, one label',
  LARGE_MULTI: 'Large, several labels',
};

/** The desk's ship-by filter (the route's own values). */
export type DeskDue = 'overdue' | 'today' | 'tomorrow';

/** Grams as kilograms with two decimals, for the weight fields. */
export const kg = (g: number) => (g / 1000).toFixed(2);

/** A rule's conditions in plain words (SHP-3). `account` and `company` name the ids. */
export function conditionText(
  c: ShippingRule['conditions'],
  account: (id: string) => string,
  company: (id: string) => string,
): string {
  const parts: string[] = [];
  const PROVIDER: Record<string, string> = { amazon: 'Amazon', ebay: 'eBay', website: 'Website' };
  if (c.provider) parts.push(`${PROVIDER[c.provider] ?? c.provider} orders`);
  if (c.channel_account_id) parts.push(`from ${account(c.channel_account_id)}`);
  if (c.company_id) parts.push(`for ${company(c.company_id)}`);
  const range = (lo: number | undefined, hi: number | undefined, unit: (n: number) => string) =>
    lo !== undefined && hi !== undefined
      ? `${unit(lo)} to ${unit(hi)}`
      : lo !== undefined
        ? `${unit(lo)} or more`
        : hi !== undefined
          ? `up to ${unit(hi)}`
          : null;
  const w = range(c.weight_min_g, c.weight_max_g, (g) => `${kg(g)} kg`);
  if (w) parts.push(w);
  const n = range(
    c.item_count_min,
    c.item_count_max,
    (x) => `${String(x)} item${x === 1 ? '' : 's'}`,
  );
  if (n) parts.push(n);
  if (c.postcode_prefixes?.length)
    parts.push(`postcodes starting ${c.postcode_prefixes.join(', ')}`);
  return parts.length ? parts.join(', ') : 'Every order';
}

/** Postcode prefixes as typed ("ab, iv1 HS") to the route's form: upper case, 1 to 4 characters. */
export function parsePrefixes(text: string): string[] | null {
  const items = text
    .split(/[\s,]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);
  if (items.length > 50 || items.some((x) => !/^[A-Z0-9]{1,4}$/.test(x))) return null;
  return [...new Set(items)];
}
