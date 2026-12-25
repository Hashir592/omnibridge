/*
 * AD-2: changing and making campaigns, ad groups, ads and keywords. One request a call and never a
 * second try: after a lost answer the caller looks first (lookups.ts). Amazon answers per item.
 */
import { defineParser, type AccessToken } from '@omnibridge/provider-kit';
import { z } from 'zod';
import { readAdsJson, type AdsClient } from './client.ts';
import {
  AD_PRODUCT_NAMES,
  BID_STRATEGY_NAMES,
  BUDGET_PERIOD_NAMES,
  BUDGET_TYPE,
  ITEM_CODES,
  MATCH_TYPE_NAMES,
  ONE_MARKETPLACE,
  PATHS,
  PRODUCT_AD,
  PRODUCT_BY_SKU,
  STATE_NAMES,
  TARGET_KEYWORD,
  UK_MARKETPLACE,
  WRITTEN,
} from './names.ts';
import {
  ADS_WRITE_MAX,
  type AdProduct,
  type AdsCampaignChange,
  type AdsNewKeyword,
  type AdsWriteResult,
  type AmazonAdsWriter,
} from './types.ts';
import { AmazonId, checkCount, poundsFromPence, startOfLondonDay } from './values.ts';

const SP = 'sponsored_products';
const adProduct = AD_PRODUCT_NAMES[SP];
const UNKNOWN: AdsWriteResult = { result: 'unknown' };

/** One item of a list; what else it holds is looked at piece by piece, as any may be missing. */
const Indexed = z.looseObject({ index: z.number().int() });
const Done = z.array(Indexed).nullish();
/** The 207 of every write. A list that is missing or null is empty. */
const AnswerV1 = defineParser(
  'amazon_ads',
  'write_answer',
  1,
  z.object({
    success: Done,
    partialSuccess: Done,
    error: z
      .array(
        z.object({
          index: z.number().int(),
          errors: z.array(z.object({ code: z.string().nullish() })).nullish(),
        }),
      )
      .nullish(),
  }),
);
const Written = z.record(z.string(), z.unknown());

/** The most telling meaning of an item's codes; "try again" only when no code says otherwise. */
function meaningOf(codes: readonly (string | null | undefined)[]): AdsWriteResult {
  const isOne = (known: readonly string[]) => (code: string | null | undefined) =>
    typeof code === 'string' && known.includes(code);
  for (const result of ['exists', 'gone', 'out_of_range'] as const) {
    if (codes.some(isOne(ITEM_CODES[result]))) return { result };
  }
  const again = codes.length > 0 && codes.every(isOne(ITEM_CODES.retry));
  return { result: again ? 'retry' : 'refused' };
}

type Entity = keyof typeof WRITTEN;

/** What Amazon says of each of `count` items. An item it names not once, but never or twice, is unknown. */
function resultsOf(
  entity: Entity,
  answer: ReturnType<typeof AnswerV1.parse>,
  count: number,
  /** The IDs asked for, in an update: a success with another ID is not this item's. */
  asked: readonly string[] | undefined,
): AdsWriteResult[] {
  const { single, id: idKey } = WRITTEN[entity];
  // An ad in the third list exists, with errors. No other kind of thing has that list.
  const made = [
    ...(answer.success ?? []),
    ...(entity === 'ads' ? (answer.partialSuccess ?? []) : []),
  ];
  const said: { index: number; result: AdsWriteResult }[] = [
    ...made.map((item) => {
      const id = AmazonId.safeParse(Written.safeParse(item[single]).data?.[idKey]).data;
      const sure = id !== undefined && (asked === undefined || asked[item.index] === id);
      return { index: item.index, result: sure ? { result: 'done' as const, id } : UNKNOWN };
    }),
    ...(answer.error ?? []).map((item) => ({
      index: item.index,
      result: meaningOf((item.errors ?? []).map((e) => e.code)),
    })),
  ];
  return Array.from({ length: count }, (_, index) => {
    const [only, ...more] = said.filter((s) => s.index === index);
    return only === undefined || more.length > 0 ? UNKNOWN : only.result;
  });
}

/** The budget is always sent whole. Sponsored Display's has no period in a request. */
const budgetsOf = (
  product: AdProduct,
  budget: NonNullable<AdsCampaignChange['budget']>,
): readonly object[] => [
  {
    budgetType: BUDGET_TYPE,
    ...(product === 'sponsored_display'
      ? {}
      : { recurrenceTimePeriod: BUDGET_PERIOD_NAMES[budget.period] }),
    budgetValue: {
      monetaryBudgetValue: { monetaryBudget: { value: poundsFromPence(budget.pence) } },
    },
  },
];

const stateOf = (state: keyof typeof STATE_NAMES | undefined) =>
  state === undefined ? {} : { state: STATE_NAMES[state] };

/** An update that names only an ID is a mistake of ours, not something to send. */
function changing(id: Readonly<Record<string, string>>, fields: object): object {
  if (Object.keys(fields).length === 0) throw new Error('An Amazon Ads edit changes nothing');
  return { ...id, ...fields };
}

/** The parent of a keyword says its level, so only one is ever named. */
function keywordOf(keyword: AdsNewKeyword): object {
  const parent = !keyword.negative
    ? { adGroupId: keyword.adGroupId }
    : keyword.level === 'campaign'
      ? { campaignId: keyword.parentId }
      : { adGroupId: keyword.parentId };
  return {
    adProduct,
    ...parent,
    negative: keyword.negative,
    state: STATE_NAMES.enabled,
    targetType: TARGET_KEYWORD,
    ...(keyword.negative || keyword.bidPence === null
      ? {}
      : { bid: { bid: poundsFromPence(keyword.bidPence) } }),
    targetDetails: {
      keywordTarget: { keyword: keyword.text, matchType: MATCH_TYPE_NAMES[keyword.matchType] },
    },
  };
}

type Edits = Pick<
  AmazonAdsWriter,
  | 'updateCampaigns'
  | 'updateAdGroupBids'
  | 'updateTargets'
  | 'createCampaign'
  | 'createAdGroup'
  | 'createProductAds'
  | 'createKeywords'
>;

export function createEdits(call: AdsClient): Edits {
  const send = async (
    token: AccessToken,
    profileId: string,
    path: string,
    entity: Entity,
    items: readonly object[],
    asked?: readonly { readonly id: string }[],
  ): Promise<AdsWriteResult[]> => {
    const body = { [entity]: items };
    const res = await call(token, { family: 'campaigns', path, profileId, body });
    const answer = AnswerV1.parse(await readAdsJson(res));
    return resultsOf(
      entity,
      answer,
      items.length,
      asked?.map((a) => a.id),
    );
  };

  return {
    async updateCampaigns(token, profileId, product, changes) {
      checkCount(changes, ADS_WRITE_MAX[product]);
      const items = changes.map((c) =>
        changing(
          { campaignId: c.id },
          {
            ...stateOf(c.state),
            ...(c.budget === undefined ? {} : { budgets: budgetsOf(product, c.budget) }),
          },
        ),
      );
      // Verify live: a request does not say its ad product, nor how Amazon picks the limit.
      return send(token, profileId, PATHS.updateCampaigns, 'campaigns', items, changes);
    },

    async updateAdGroupBids(token, profileId, changes) {
      checkCount(changes, ADS_WRITE_MAX[SP]);
      const items = changes.map((c) => ({
        adGroupId: c.id,
        bid: { defaultBid: poundsFromPence(c.defaultBidPence) },
      }));
      return send(token, profileId, PATHS.updateAdGroups, 'adGroups', items, changes);
    },

    async updateTargets(token, profileId, changes) {
      checkCount(changes, ADS_WRITE_MAX[SP]);
      const items = changes.map((c) =>
        changing(
          { targetId: c.id },
          {
            ...stateOf(c.state),
            ...(c.bidPence === undefined ? {} : { bid: { bid: poundsFromPence(c.bidPence) } }),
          },
        ),
      );
      return send(token, profileId, PATHS.updateTargets, 'targets', items, changes);
    },

    async createCampaign(token, profileId, campaign) {
      const item = {
        adProduct,
        name: campaign.name,
        // ADR-116 14: nothing spends before a person turns it on.
        state: STATE_NAMES.paused,
        // Verify live: whose midnight counts, and whether today is accepted, is not documented.
        startDateTime: startOfLondonDay(campaign.startDate),
        marketplaceScope: ONE_MARKETPLACE,
        marketplaces: [UK_MARKETPLACE],
        autoCreationSettings: { autoCreateTargets: campaign.targeting === 'auto' },
        budgets: budgetsOf(SP, { period: 'daily', pence: campaign.dailyBudgetPence }),
        // Always sent: which one Amazon uses by itself is not documented.
        optimizations: { bidSettings: { bidStrategy: BID_STRATEGY_NAMES[campaign.bidStrategy] } },
      };
      const [result] = await send(token, profileId, PATHS.createCampaigns, 'campaigns', [item]);
      return result ?? UNKNOWN;
    },

    async createAdGroup(token, profileId, group) {
      const item = {
        adProduct,
        campaignId: group.campaignId,
        name: group.name,
        state: STATE_NAMES.enabled,
        bid: { defaultBid: poundsFromPence(group.defaultBidPence) },
      };
      const [result] = await send(token, profileId, PATHS.createAdGroups, 'adGroups', [item]);
      return result ?? UNKNOWN;
    },

    async createProductAds(token, profileId, adGroupId, skus) {
      checkCount(skus, ADS_WRITE_MAX[SP]);
      // Verify live: whether an ad also needs its marketplace scope is not documented.
      const items = skus.map((sku) => ({
        adProduct,
        adType: PRODUCT_AD,
        adGroupId,
        state: STATE_NAMES.enabled,
        creative: {
          productCreative: {
            productCreativeSettings: {
              advertisedProduct: { productIdType: PRODUCT_BY_SKU, productId: sku },
            },
          },
        },
      }));
      return send(token, profileId, PATHS.createAds, 'ads', items);
    },

    async createKeywords(token, profileId, keywords) {
      checkCount(keywords, ADS_WRITE_MAX[SP]);
      const items = keywords.map(keywordOf);
      return send(token, profileId, PATHS.createTargets, 'targets', items);
    },
  };
}
