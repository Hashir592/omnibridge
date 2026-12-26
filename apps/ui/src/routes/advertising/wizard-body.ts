/** The new campaign's form to the body the server takes, checked step by step (AD-2). */
import type { AdsMatchType, AdsNewCampaign } from './api.ts';
import { amount, keywordLines, keywordProblem, LIMITS } from './rules.ts';

export const STEPS = ['campaign', 'products', 'keywords', 'check'] as const;
export type Step = (typeof STEPS)[number];

export interface CampaignForm {
  profile: string;
  name: string;
  targeting: 'auto' | 'manual';
  budget: string;
  start: string;
  strategy: 'down_only' | 'up_and_down' | 'fixed';
  listings: Array<{ id: string; name: string }>;
  group: string;
  bid: string;
  keywords: string;
  match: AdsMatchType;
  negatives: string;
  switchOn: boolean;
}

export const emptyCampaign = (profile: string, today: string): CampaignForm => ({
  profile,
  name: '',
  targeting: 'auto',
  budget: '10.00',
  start: today,
  strategy: 'down_only',
  listings: [],
  group: 'Main range',
  bid: '0.40',
  keywords: '',
  match: 'exact',
  negatives: '',
  switchOn: true,
});

const firstProblem = (lines: string[], most: number): string | undefined =>
  lines.length > most
    ? `At most ${String(most)} at a time.`
    : (lines.map((l) => keywordProblem(l)).find((p) => p !== null) ?? undefined);

export function stepErrors(
  f: CampaignForm,
  step: Step,
  today: string,
): Partial<Record<keyof CampaignForm, string>> {
  const found: Partial<Record<keyof CampaignForm, string | undefined>> = {};
  if (step === 'campaign') {
    if (f.name.trim() === '') found.name = 'Give the campaign a name.';
    found.budget = amount(f.budget, LIMITS.budget).error;
    if (f.start < today) found.start = 'Today or later.';
  }
  if (step === 'products') {
    if (f.listings.length === 0) found.listings = 'Choose at least one product.';
    if (f.listings.length > 100) found.listings = 'Choose at most 100 products.';
  }
  if (step === 'keywords') {
    if (f.group.trim() === '') found.group = 'Give the ad group a name.';
    found.bid = amount(f.bid, LIMITS.bid).error;
    const keywords = keywordLines(f.keywords);
    if (f.targeting === 'manual')
      found.keywords =
        keywords.length === 0 ? 'Enter at least one keyword.' : firstProblem(keywords, 500);
    found.negatives = firstProblem(keywordLines(f.negatives), 200);
  }
  return Object.fromEntries(Object.entries(found).filter(([, v]) => v !== undefined));
}

export function campaignBody(f: CampaignForm): AdsNewCampaign {
  const common = {
    profile_id: f.profile,
    name: f.name.trim(),
    daily_budget_pence: amount(f.budget, LIMITS.budget).pence ?? 0,
    start_date: f.start,
    bid_strategy: f.strategy,
    ad_group_name: f.group.trim(),
    default_bid_pence: amount(f.bid, LIMITS.bid).pence ?? 0,
    listing_ids: f.listings.map((l) => l.id),
    negatives: keywordLines(f.negatives).map((text) => ({ text, match_type: 'exact' as const })),
    switch_on: f.switchOn,
  };
  return f.targeting === 'auto'
    ? { ...common, targeting: 'auto' }
    : {
        ...common,
        targeting: 'manual',
        keywords: keywordLines(f.keywords).map((text) => ({
          text,
          match_type: f.match,
          bid_pence: null,
        })),
      };
}
