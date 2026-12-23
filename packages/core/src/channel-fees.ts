import { divHalfUp, pence, type Pence } from './money.ts';

/*
 * The VAT of channel fees (FEE-2, FEE-3, ADR-112 3 and 4). Whole pence, signed: a fee is positive,
 * a fee the channel gave back is negative, and both round the same way (half up on the size). The
 * channel's own VAT figure is used when it gives one; otherwise the fee type's treatment decides,
 * and a type nobody decided claims none.
 */

/** The UK standard rate, in basis points. */
export const UK_STANDARD_VAT_BP = 2_000;

export const FEE_CHANNELS = ['amazon', 'ebay'] as const;
export type FeeChannel = (typeof FEE_CHANNELS)[number];

export type FeeTreatment = 'uk_vat' | 'reverse_charge' | 'no_vat';
export type FeeVatSource = 'channel' | 'derived' | 'undecided';

/** How a fee type's VAT is treated. `includesVat` says whether the channel's amount holds it. */
export interface FeeRule {
  treatment: FeeTreatment;
  /** Only for `uk_vat`, else null. */
  includesVat: boolean | null;
}

export interface FeeAmounts {
  treatment: FeeTreatment | null;
  source: FeeVatSource;
  net: Pence;
  vat: Pence;
  gross: Pence;
  /** FEE-3: owed and claimed at once. Never part of `vat` or the gross. */
  reverseChargeVat: Pence;
}

/** numerator / denominator, half up on the size, with the sign kept. */
function divSigned(numerator: bigint, denominator: bigint): Pence {
  return pence(
    numerator < 0n ? -divHalfUp(-numerator, denominator) : divHalfUp(numerator, denominator),
  );
}

const RATE = BigInt(UK_STANDARD_VAT_BP);

/**
 * One fee's figures from the channel's amount. A channel that says 0 VAT on a reverse-charged type
 * only confirms it: the reverse charge still counts.
 */
export function feeAmounts(
  amount: Pence,
  channelVat: Pence | null,
  rule: FeeRule | undefined,
): FeeAmounts {
  const plain = { net: amount, vat: pence(0n), gross: amount, reverseChargeVat: pence(0n) };
  if (channelVat !== null && !(channelVat === 0n && rule?.treatment === 'reverse_charge')) {
    return {
      treatment: channelVat === 0n ? 'no_vat' : 'uk_vat',
      source: 'channel',
      net: pence(amount - channelVat),
      vat: channelVat,
      gross: amount,
      reverseChargeVat: pence(0n),
    };
  }
  if (rule === undefined) return { ...plain, treatment: null, source: 'undecided' };
  const derived = { treatment: rule.treatment, source: 'derived' as const };
  if (rule.treatment === 'no_vat') return { ...plain, ...derived };
  if (rule.treatment === 'reverse_charge') {
    return { ...plain, ...derived, reverseChargeVat: divSigned(amount * RATE, 10_000n) };
  }
  if (rule.includesVat === false) {
    const vat = divSigned(amount * RATE, 10_000n);
    return { ...plain, ...derived, vat, gross: pence(amount + vat) };
  }
  const vat = divSigned(amount * RATE, 10_000n + RATE);
  return { ...plain, ...derived, net: pence(amount - vat), vat };
}

interface KnownFee {
  label: string;
  rule?: FeeRule;
}

/**
 * PRD FEE-2: Amazon charges 20% UK VAT on most fees. Whether its amount holds the VAT is not proven
 * (verify live), so "holds it" is the default: it claims less (ADR-112 4).
 */
const AMAZON_UK: FeeRule = { treatment: 'uk_vat', includesVat: true };
const amazon = (label: string): KnownFee => ({ label, rule: AMAZON_UK });

/**
 * The fee types OmniBridge knows by name. eBay's have a name and no rule: the PRD says nothing about
 * their VAT, so an admin decides. Any other code is shown readable and claims nothing.
 */
const KNOWN: Readonly<Record<FeeChannel, Readonly<Record<string, KnownFee>>>> = {
  amazon: {
    Commission: amazon('Referral fee'),
    RefundCommission: amazon('Refund administration fee'),
    FixedClosingFee: amazon('Per-item fee'),
    VariableClosingFee: amazon('Closing fee'),
    PerItemFee: amazon('Per-item fee'),
    DigitalServicesFee: amazon('Digital services fee'),
    ShippingChargeback: amazon('Shipping chargeback'),
    GiftwrapChargeback: amazon('Gift wrap chargeback'),
    FBAPerUnitFulfillmentFee: amazon('FBA fulfilment fee'),
    FBAPerOrderFulfillmentFee: amazon('FBA fulfilment fee per order'),
    FBAWeightBasedFee: amazon('FBA weight fee'),
    FBAStorageFee: amazon('FBA storage fee'),
    FBALongTermStorageFee: amazon('FBA long-term storage fee'),
    FBARemovalFee: amazon('FBA removal fee'),
    FBADisposalFee: amazon('FBA disposal fee'),
    FBAInboundTransportationFee: amazon('FBA inbound transport fee'),
    Subscription: amazon('Subscription'),
    ProductAdsPayment: amazon('Advertising'),
  },
  ebay: {
    FINAL_VALUE_FEE: { label: 'Final value fee' },
    FINAL_VALUE_FEE_FIXED_PER_ORDER: { label: 'Fixed fee per order' },
    FINAL_VALUE_SHIPPING_FEE: { label: 'Final value fee on postage' },
    INSERTION_FEE: { label: 'Listing fee' },
    AD_FEE: { label: 'Promoted listings fee' },
    PREMIUM_AD_FEES: { label: 'Priority promoted listings fee' },
    INTERNATIONAL_FEE: { label: 'International fee' },
    BELOW_STANDARD_FEE: { label: 'Below standard fee' },
    HIGH_ITEM_NOT_AS_DESCRIBED_FEE: { label: 'High "not as described" fee' },
    REGULATORY_OPERATING_FEE: { label: 'Regulatory operating fee' },
    PAYMENT_DISPUTE_FEE: { label: 'Payment dispute fee' },
    SHIPPING_LABEL: { label: 'Postage label bought on eBay' },
  },
};

const known = (channel: FeeChannel, code: string): KnownFee | undefined =>
  Object.hasOwn(KNOWN[channel], code) ? KNOWN[channel][code] : undefined;

/** OmniBridge's own suggestion for a fee type; undefined: an admin decides, and it claims no VAT. */
export function defaultFeeRule(channel: FeeChannel, code: string): FeeRule | undefined {
  return known(channel, code)?.rule;
}

/** The type in words: ours, or the channel's own word made readable. */
export function feeLabel(channel: FeeChannel, code: string): string {
  const ours = known(channel, code)?.label;
  if (ours !== undefined) return ours;
  const words = code
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter((w) => w !== '')
    .map((w) => (/^(FBA|VAT|UK|EU)$/.test(w) ? w : w.toLowerCase()))
    .join(' ');
  return words === '' ? 'Other fee' : words.charAt(0).toUpperCase() + words.slice(1);
}
