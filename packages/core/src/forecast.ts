/*
 * The stock forecast per Master SKU (FC-1, FC-2, ADR-115): statistical formulas only. Everything
 * that is rounded or compared is an exact fraction of whole numbers, because floating point turns
 * a need of exactly 8 units into 9.
 */

/** `num / den`, with `den` above 0. */
export interface Fraction {
  num: bigint;
  den: bigint;
}

export interface SkuDemand {
  /** The Master SKU's code. */
  sku: string;
  /** Whole component units sold in the last 7, 30 and 90 days, without FBA. */
  sold7: number;
  sold30: number;
  sold90: number;
  /** Days since the SKU's first day. */
  ageDays: number;
  /** Negative when oversold. */
  available: number;
  /** Null: not set. */
  leadDays: number | null;
  safetyDays: number | null;
  targetCoverDays: number | null;
}

/** In the order of the list, most urgent first. */
export const FORECAST_URGENCIES = ['now', 'soon', 'needs_settings', 'ok', 'no_sales'] as const;
export type ForecastUrgency = (typeof FORECAST_URGENCIES)[number];

export interface SkuForecast {
  sku: string;
  /** Units a day to 1 decimal, for display only: never calculate with these. */
  velocity7: number;
  velocity30: number;
  velocity90: number;
  blendedVelocity: number;
  /** Whole days, rounded down. Null without sales. */
  daysOfCover: number | null;
  /** For sorting (`byUrgency`). It holds bigints, so leave it out of JSON. */
  exactCover: Fraction | null;
  /** Null without a lead time or safety days. */
  reorderPoint: number | null;
  /** Null without target cover days. */
  suggestedOrder: number | null;
  /** FC-2: the cover is below lead time + safety days. */
  low: boolean;
  urgency: ForecastUrgency;
}

/** A new SKU is divided by its own age, but one good first day must not count as a week of them. */
const MIN_AGE_DAYS = 7;

/** Only for the screen: how far above the low-stock limit a SKU is shown as "soon". No alert. */
export const SOON_MARGIN_DAYS = 14;

/** A figure that is not whole, or is below 0, is a mistake of the caller. */
function count(name: string, value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a whole number of 0 or more, got ${String(value)}`);
  }
  return BigInt(value);
}

const countOrNull = (name: string, value: number | null): bigint | null =>
  value === null ? null : count(name, value);

/** Both for a `num` of 0 or more. */
const roundDown = ({ num, den }: Fraction): number => Number(num / den);
const roundUp = ({ num, den }: Fraction): number => Number((num + den - 1n) / den);

/** To 1 decimal, half up. */
const oneDecimal = ({ num, den }: Fraction): number => Number((num * 20n + den) / (den * 2n)) / 10;

export function forecastSku(demand: SkuDemand): SkuForecast {
  const { sku } = demand;
  const age = Math.max(MIN_AGE_DAYS, demand.ageDays);
  const velocity = (name: string, sold: number, window: number): Fraction => ({
    num: count(name, sold),
    den: count('ageDays', Math.min(window, age)),
  });
  const v7 = velocity('sold7', demand.sold7, 7);
  const v30 = velocity('sold30', demand.sold30, 30);
  const v90 = velocity('sold90', demand.sold90, 90);
  // 0.5 x v7 + 0.3 x v30 + 0.2 x v90, over one common denominator.
  const blended: Fraction = {
    num:
      5n * v7.num * v30.den * v90.den +
      3n * v30.num * v7.den * v90.den +
      2n * v90.num * v7.den * v30.den,
    den: 10n * v7.den * v30.den * v90.den,
  };

  const lead = countOrNull('leadDays', demand.leadDays);
  const safety = countOrNull('safetyDays', demand.safetyDays);
  const target = countOrNull('targetCoverDays', demand.targetCoverDays);
  const limit = lead === null || safety === null ? null : lead + safety;

  const available = BigInt(demand.available);
  const inStock = available < 0n ? 0n : available;
  const exactCover: Fraction | null =
    blended.num === 0n ? null : { num: inStock * blended.den, den: blended.num };
  const coverBelow = (days: bigint): boolean =>
    exactCover !== null && exactCover.num < days * exactCover.den;

  let suggestedOrder: number | null = null;
  if (target !== null) {
    // The real figure, not `inStock`: what is oversold has to be ordered too.
    const short = blended.num * target - available * blended.den;
    suggestedOrder = short <= 0n ? 0 : roundUp({ num: short, den: blended.den });
  }

  const low = limit !== null && coverBelow(limit);
  let urgency: ForecastUrgency = 'ok';
  if (exactCover === null) urgency = 'no_sales';
  else if (limit === null) urgency = 'needs_settings';
  else if (low) urgency = 'now';
  else if (coverBelow(limit + BigInt(SOON_MARGIN_DAYS))) urgency = 'soon';

  return {
    sku,
    velocity7: oneDecimal(v7),
    velocity30: oneDecimal(v30),
    velocity90: oneDecimal(v90),
    blendedVelocity: oneDecimal(blended),
    daysOfCover: exactCover === null ? null : roundDown(exactCover),
    exactCover,
    reorderPoint: limit === null ? null : roundUp({ num: blended.num * limit, den: blended.den }),
    suggestedOrder,
    low,
    urgency,
  };
}

/** FC-2: by urgency, then the least cover first, then the SKU code. For `Array.sort`. */
export function byUrgency(
  a: Pick<SkuForecast, 'sku' | 'urgency' | 'exactCover'>,
  b: Pick<SkuForecast, 'sku' | 'urgency' | 'exactCover'>,
): number {
  const group = FORECAST_URGENCIES.indexOf(a.urgency) - FORECAST_URGENCIES.indexOf(b.urgency);
  if (group !== 0) return group;
  // Inside a group both have a cover, or neither has ('no_sales').
  if (a.exactCover !== null && b.exactCover !== null) {
    const left = a.exactCover.num * b.exactCover.den;
    const right = b.exactCover.num * a.exactCover.den;
    if (left !== right) return left < right ? -1 : 1;
  }
  if (a.sku === b.sku) return 0;
  return a.sku < b.sku ? -1 : 1;
}

/** The tabs of the list (FC-2). `now` is what raises a notice, and what Home counts. */
export const FORECAST_VIEWS = ['now', 'reorder', 'needs_settings', 'all'] as const;
export type ForecastView = (typeof FORECAST_VIEWS)[number];

export function inForecastView(view: ForecastView, urgency: ForecastUrgency): boolean {
  if (view === 'all') return true;
  if (view === 'reorder') return urgency === 'now' || urgency === 'soon';
  return urgency === view;
}

// ---- The guard for future models (FC-3) ----------------------------------------------------------

/** One input of a model, with every source its data came from. */
export interface ModelInput {
  origins: readonly string[];
}

export class ModelInputRefused extends Error {
  constructor(index: number, why: string) {
    super(`Model input ${String(index)} ${why}`);
    this.name = 'ModelInputRefused';
  }
}

/**
 * FC-3: v1 has no model. Any future one must take its inputs through here: data from eBay may
 * never reach a model, and data of an unknown origin could be from eBay. The formulas above are
 * not a model and do not use it.
 */
export function guardModelInputs<T extends ModelInput>(inputs: readonly T[]): readonly T[] {
  for (const [index, input] of inputs.entries()) {
    const origins = input.origins.map((origin) => origin.trim().toLowerCase());
    if (origins.length === 0 || origins.includes('')) {
      throw new ModelInputRefused(index, 'does not say where its data came from');
    }
    // Anywhere in the name: `ebay_messages` is eBay's data too.
    if (origins.some((origin) => origin.includes('ebay'))) {
      throw new ModelInputRefused(index, 'has data from eBay');
    }
  }
  return inputs;
}
