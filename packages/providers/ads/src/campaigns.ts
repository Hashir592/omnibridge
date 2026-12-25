/* ADS-3: campaigns, ad groups and targets, a page at a time and one ad product at a time. */
import {
  defineParser,
  freeText,
  type AccessToken,
  type Page,
  type SetAside,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { readAdsJson, type AdsClient } from './client.ts';
import {
  AD_PRODUCT_NAMES,
  BID_STRATEGIES,
  BUDGET_PERIODS,
  GBP,
  LEVEL_AD_GROUP,
  LEVEL_CAMPAIGN,
  MATCH_TYPES,
  PAGE_SIZE,
  PATHS,
  STATE_OF,
  STATES,
  TARGET_KINDS,
} from './names.ts';
import type { AdProduct, AdsAdGroupInfo, AdsCampaignInfo, AdsTargetInfo } from './types.ts';
import { AmazonId, LondonDay, Pence } from './values.ts';

/** A state nobody knows is refused: an advert wrongly shown as paused may be spending. */
const State = z.enum(STATES).transform((s) => STATE_OF[s]);
const Name = freeText(500);
const NextToken = z.string().nullish();

const CampaignsV1 = defineParser(
  'amazon_ads',
  'campaign_page',
  1,
  z.object({
    campaigns: z.array(
      z.object({
        campaignId: AmazonId,
        name: Name,
        state: State,
        startDateTime: LondonDay.nullish(),
        endDateTime: LondonDay.nullish(),
        autoCreationSettings: z.object({ autoCreateTargets: z.boolean().nullish() }).nullish(),
        budgets: z
          .array(
            z.object({
              recurrenceTimePeriod: z.string().nullish(),
              budgetValue: z
                .object({
                  monetaryBudgetValue: z
                    .object({
                      monetaryBudget: z.object({
                        value: Pence,
                        currencyCode: z.string().nullish(),
                      }),
                    })
                    .nullish(),
                })
                .nullish(),
            }),
          )
          .nullish(),
        optimizations: z
          .object({ bidSettings: z.object({ bidStrategy: z.string().nullish() }).nullish() })
          .nullish(),
      }),
    ),
    nextToken: NextToken,
  }),
);
type RawCampaign = ReturnType<typeof CampaignsV1.parse>['campaigns'][number];

const AdGroupsV1 = defineParser(
  'amazon_ads',
  'ad_group_page',
  1,
  z.object({
    adGroups: z.array(
      z.object({
        adGroupId: AmazonId,
        campaignId: AmazonId,
        name: Name,
        state: State,
        bid: z
          .object({ defaultBid: Pence.nullish(), currencyCode: z.string().nullish() })
          .nullish(),
      }),
    ),
    nextToken: NextToken,
  }),
);

const Words = freeText(500).nullish();
const TargetsV1 = defineParser(
  'amazon_ads',
  'target_page',
  1,
  z.object({
    targets: z.array(
      z.object({
        targetId: AmazonId,
        campaignId: AmazonId.nullish(),
        adGroupId: AmazonId.nullish(),
        targetLevel: z.string(),
        negative: z.boolean(),
        state: State,
        targetType: z.string().min(1).max(100),
        bid: z.object({ bid: Pence.nullish(), currencyCode: z.string().nullish() }).nullish(),
        targetDetails: z
          .object({
            keywordTarget: z.object({ keyword: Words, matchType: z.string().nullish() }).nullish(),
            productTarget: z
              .object({ product: z.object({ productId: Words }).nullish() })
              .nullish(),
            productCategoryTarget: z
              .object({
                productCategoryRefinement: z
                  .object({
                    productCategoryRefinement: z
                      .object({ productCategoryId: Words, productCategoryIdResolved: Words })
                      .nullish(),
                  })
                  .nullish(),
              })
              .nullish(),
            themeTarget: z.object({ matchType: Words }).nullish(),
          })
          .nullish(),
      }),
    ),
    nextToken: NextToken,
  }),
);
type RawTarget = ReturnType<typeof TargetsV1.parse>['targets'][number];

/** What else a query asks for, such as IDs (AD-2), in Amazon's own form. */
export type Filters = Readonly<
  Record<string, { readonly include: readonly unknown[]; readonly queryTermMatchType?: string }>
>;

/** The query they all share. The next page wants the same filters again. */
function query(
  entity: keyof typeof PAGE_SIZE,
  product: AdProduct,
  page: string | undefined,
  filters: Filters,
) {
  return {
    ...filters,
    adProductFilter: { include: [AD_PRODUCT_NAMES[product]] },
    stateFilter: { include: STATES },
    maxResults: PAGE_SIZE[entity][product],
    ...(page === undefined ? {} : { nextToken: page }),
  };
}

export async function ask(
  call: AdsClient,
  token: AccessToken,
  profileId: string,
  entity: keyof typeof PAGE_SIZE,
  product: AdProduct,
  page: string | undefined,
  filters: Filters = {},
): Promise<unknown> {
  const res = await call(token, {
    family: 'campaigns',
    path: PATHS[entity],
    profileId,
    body: query(entity, product, page, filters),
  });
  return readAdsJson(res);
}

/** TEN-6: only pounds are money here; anything else is as good as not given. */
const inPounds = (pence: number | null | undefined, currency: string | null | undefined) =>
  currency === GBP ? (pence ?? null) : null;

/** A Sponsored Display budget is always for a day, and need not say so. */
function budgetOf(raw: RawCampaign, product: AdProduct): AdsCampaignInfo['budget'] {
  const budget = raw.budgets?.[0];
  const money = budget?.budgetValue?.monetaryBudgetValue?.monetaryBudget;
  const pence = inPounds(money?.value, money?.currencyCode);
  const said = budget?.recurrenceTimePeriod;
  const period = said
    ? BUDGET_PERIODS.get(said)
    : product === 'sponsored_display'
      ? 'daily'
      : undefined;
  return pence === null || period === undefined ? null : { period, pence };
}

function targetingOf(raw: RawCampaign, product: AdProduct): AdsCampaignInfo['targeting'] {
  const auto = raw.autoCreationSettings?.autoCreateTargets;
  if (product !== 'sponsored_products' || typeof auto !== 'boolean') return null;
  return auto ? 'auto' : 'manual';
}

export async function readCampaigns(
  call: AdsClient,
  token: AccessToken,
  profileId: string,
  product: AdProduct,
  page: string | undefined,
  filters?: Filters,
): Promise<Page<AdsCampaignInfo>> {
  const body = CampaignsV1.parse(
    await ask(call, token, profileId, 'campaigns', product, page, filters),
  );
  return {
    items: body.campaigns.map((c) => ({
      id: c.campaignId,
      name: c.name,
      adProduct: product,
      targeting: targetingOf(c, product),
      state: c.state,
      budget: budgetOf(c, product),
      startDate: c.startDateTime ?? null,
      endDate: c.endDateTime ?? null,
      bidStrategy: BID_STRATEGIES.get(c.optimizations?.bidSettings?.bidStrategy ?? '') ?? null,
    })),
    next: body.nextToken || undefined,
  };
}

export async function readAdGroups(
  call: AdsClient,
  token: AccessToken,
  profileId: string,
  product: AdProduct,
  page: string | undefined,
  filters?: Filters,
): Promise<Page<AdsAdGroupInfo>> {
  const body = AdGroupsV1.parse(
    await ask(call, token, profileId, 'adGroups', product, page, filters),
  );
  return {
    items: body.adGroups.map((g) => ({
      id: g.adGroupId,
      campaignId: g.campaignId,
      name: g.name,
      state: g.state,
      defaultBidPence: inPounds(g.bid?.defaultBid, g.bid?.currencyCode),
    })),
    next: body.nextToken || undefined,
  };
}

/** What a target aims at. A type that is new, or comes without its words, is `other`. */
function aimOf(raw: RawTarget): Pick<AdsTargetInfo, 'kind' | 'text' | 'matchType'> {
  const kind = TARGET_KINDS.get(raw.targetType) ?? 'other';
  const details = raw.targetDetails;
  const category = details?.productCategoryTarget?.productCategoryRefinement;
  const words = {
    keyword: details?.keywordTarget?.keyword,
    product: details?.productTarget?.product?.productId,
    // The category's name when Amazon gives it, else its number.
    category:
      category?.productCategoryRefinement?.productCategoryIdResolved ??
      category?.productCategoryRefinement?.productCategoryId,
    auto: details?.themeTarget?.matchType?.toLowerCase(),
    other: undefined,
  }[kind];
  if (!words) return { kind: 'other', text: raw.targetType.toLowerCase(), matchType: null };
  return {
    kind,
    text: words,
    matchType:
      kind === 'keyword'
        ? (MATCH_TYPES.get(details?.keywordTarget?.matchType ?? '') ?? null)
        : null,
  };
}

export async function readTargets(
  call: AdsClient,
  token: AccessToken,
  profileId: string,
  product: AdProduct,
  page: string | undefined,
  filters?: Filters,
): Promise<Page<AdsTargetInfo>> {
  const body = TargetsV1.parse(
    await ask(call, token, profileId, 'targets', product, page, filters),
  );
  const items: AdsTargetInfo[] = [];
  const setAside: SetAside[] = [];
  for (const t of body.targets) {
    // Only the level decides: Amazon may give the other ID as well.
    const adGroupId = t.targetLevel === LEVEL_AD_GROUP ? (t.adGroupId ?? undefined) : null;
    const known = t.targetLevel === LEVEL_AD_GROUP || t.targetLevel === LEVEL_CAMPAIGN;
    // Verify live: the specification gives the campaign on campaign-level targets only, the
    // guide's answer on both. A target without a place at all is counted, not guessed.
    if (!known || adGroupId === undefined || (adGroupId === null && !t.campaignId)) {
      setAside.push({ externalId: t.targetId, reason: 'unreadable' });
      continue;
    }
    items.push({
      id: t.targetId,
      campaignId: t.campaignId ?? null,
      adGroupId,
      negative: t.negative,
      ...aimOf(t),
      state: t.state,
      // Amazon answers with a bid on negatives too; it means nothing there.
      bidPence: t.negative ? null : inPounds(t.bid?.bid, t.bid?.currencyCode),
    });
  }
  return { items, next: body.nextToken || undefined, setAside };
}
