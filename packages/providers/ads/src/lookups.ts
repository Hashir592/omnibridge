/*
 * AD-2: looking at single things before an edit, and after one whose answer was lost. The same
 * queries as the daily reading, with a filter: one page a call.
 */
import { defineParser, freeText } from '@omnibridge/provider-kit';
import { z } from 'zod';
import { ask, readAdGroups, readCampaigns, readTargets, type Filters } from './campaigns.ts';
import type { AdsClient } from './client.ts';
import { AD_STATE_OF, AD_STATES, EXACT_NAME, PRODUCT_BY_SKU } from './names.ts';
import { ADS_READ_IDS, type AmazonAdsWriter } from './types.ts';
import { AmazonId, checkCount } from './values.ts';

const SP = 'sponsored_products';

const AdsV1 = defineParser(
  'amazon_ads',
  'ad_page',
  1,
  z.object({
    ads: z.array(
      z.object({
        adId: AmazonId,
        adGroupId: AmazonId.nullish(),
        state: z.enum(AD_STATES).transform((s) => AD_STATE_OF[s]),
        creative: z
          .object({
            productCreative: z
              .object({
                productCreativeSettings: z
                  .object({
                    advertisedProduct: z
                      .object({
                        productIdType: z.string().nullish(),
                        productId: freeText(500).nullish(),
                      })
                      .nullish(),
                  })
                  .nullish(),
              })
              .nullish(),
          })
          .nullish(),
      }),
    ),
    nextToken: z.string().nullish(),
  }),
);

/** A filter by IDs, at most as many as one read may name. */
function including(ids: readonly string[], most: number = ADS_READ_IDS[SP]) {
  checkCount(ids, most);
  return { include: ids };
}

type Lookups = Pick<
  AmazonAdsWriter,
  'findCampaigns' | 'findAdGroups' | 'findTargets' | 'findProductAds'
>;

export function createLookups(call: AdsClient): Lookups {
  return {
    async findCampaigns(token, profileId, product, by, page) {
      if ('name' in by && by.name === '') throw new Error('A campaign has a name');
      const filters: Filters =
        'ids' in by
          ? { campaignIdFilter: including(by.ids, ADS_READ_IDS[product]) }
          : { nameFilter: { include: [by.name], queryTermMatchType: EXACT_NAME } };
      return readCampaigns(call, token, profileId, product, page, filters);
    },

    async findAdGroups(token, profileId, by, page) {
      const filters: Filters =
        'ids' in by
          ? { adGroupIdFilter: including(by.ids) }
          : { campaignIdFilter: including([by.campaignId]) };
      return readAdGroups(call, token, profileId, SP, page, filters);
    },

    async findTargets(token, profileId, by, page) {
      if ('ids' in by) {
        const filters = { targetIdFilter: including(by.ids) };
        return readTargets(call, token, profileId, SP, page, filters);
      }
      const parents = including(by.parentIds);
      const atCampaign = by.level === 'campaign';
      const negativeFilter = { include: [by.negative] };
      const filters: Filters = atCampaign
        ? { campaignIdFilter: parents, negativeFilter }
        : { adGroupIdFilter: parents, negativeFilter };
      const found = await readTargets(call, token, profileId, SP, page, filters);
      // Verify live: a campaign's filter may also find the targets of its ad groups.
      const items = found.items.filter((t) => (t.adGroupId === null) === atCampaign);
      return { ...found, items };
    },

    async findProductAds(token, profileId, adGroupId, page) {
      const filters = { adGroupIdFilter: including([adGroupId]) };
      const body = AdsV1.parse(await ask(call, token, profileId, 'ads', SP, page, filters));
      return {
        items: body.ads.map((ad) => {
          const product = ad.creative?.productCreative?.productCreativeSettings?.advertisedProduct;
          return {
            id: ad.adId,
            // Amazon need not repeat the ad group; it is the one that was asked for.
            adGroupId: ad.adGroupId ?? adGroupId,
            sku: product?.productIdType === PRODUCT_BY_SKU ? (product.productId ?? null) : null,
            state: ad.state,
          };
        }),
        next: body.nextToken || undefined,
      };
    },
  };
}
