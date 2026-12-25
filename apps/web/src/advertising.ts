import type { advertisingRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M19 Amazon Ads (ADR-116). Every route answers 404 until T-1901, T-1902 and T-1903 fill it in. */
export function advertisingHandlers(): Handlers<typeof advertisingRoutes> {
  return {
    connectAmazonAds: notFound,
    amazonAdsConnectCallback: notFound,
    getAmazonAdsConnection: notFound,
    refreshAmazonAdsProfiles: notFound,
    setAmazonAdsProfiles: notFound,
    listAdsProfiles: notFound,
    getAdsSummary: notFound,
    listAdsCampaigns: notFound,
    getAdsCampaign: notFound,
    listAdsAdGroups: notFound,
    listAdsTargets: notFound,
    listAdsNegatives: notFound,
    listAdsSearchTerms: notFound,
    listAdsProducts: notFound,
    previewAdsEdits: notFound,
    sendAdsEdits: notFound,
    listAdsChanges: notFound,
    listAdsListings: notFound,
    createAdsCampaign: notFound,
    getAdsCampaignDraft: notFound,
    resumeAdsCampaignDraft: notFound,
    listAdsNegativeSuggestions: notFound,
    getAdsSettings: notFound,
    putAdsSettings: notFound,
    importAdsReport: notFound,
    listAdsRules: notFound,
    createAdsRule: notFound,
    updateAdsRule: notFound,
    deleteAdsRule: notFound,
    orderAdsRules: notFound,
    switchAdsRule: notFound,
    dryRunAdsRule: notFound,
    listAdsRuleRuns: notFound,
    getAdsRuleRun: notFound,
  };
}
