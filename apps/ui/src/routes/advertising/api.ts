/** The Amazon Ads routes (M19: T-1901, T-1902, T-1903) through the typed client. */
import type { components, operations } from '@omnibridge/contract/client';
import { api, csrfHeaders, defined, reply, type ApiReply } from '../../auth/api.ts';

type Schemas = components['schemas'];
export type AdsProfile = Schemas['AdsProfile'];
export type AdsFreshness = Schemas['AdsFreshness'];
export type AdsMetrics = Schemas['AdsMetrics'];
export type AdsSummary = Schemas['AdsSummary'];
export type AdsCampaign = Schemas['AdsCampaign'];
export type AdsCampaignRow = Schemas['AdsCampaignRow'];
export type AdsAdGroupRow = Schemas['AdsAdGroupRow'];
export type AdsTargetRow = Schemas['AdsTargetRow'];
export type AdsNegative = Schemas['AdsNegative'];
export type AdsSearchTermRow = Schemas['AdsSearchTermRow'];
export type AdsProductRow = Schemas['AdsProductRow'];
export type AdsState = Schemas['AdsState'];
export type AdProduct = Schemas['AdProduct'];
export type AdsMatchType = Schemas['AdsMatchType'];
export type AdsEditPreview = Schemas['AdsEditPreview'];
export type AdsEditProblem = Schemas['AdsEditProblem'];
export type AdsEditsQueued = Schemas['AdsEditsQueued'];
export type AdsChange = Schemas['AdsChange'];
export type AdsChangeState = Schemas['AdsChangeState'];
export type AdsListing = Schemas['AdsListing'];
export type AdsCampaignDraft = Schemas['AdsCampaignDraft'];
export type AdsNegativeSuggestion = Schemas['AdsNegativeSuggestion'];
export type AdsSettings = Schemas['AdsSettings'];
export type AdsCsvReport = Schemas['AdsCsvReport'];
export type AdsRule = Schemas['AdsRule'];
export type AdsRuleRun = Schemas['AdsRuleRun'];
export type AdsRuleRunItem = Schemas['AdsRuleRunItem'];
export type AmazonAdsConnection = Schemas['AmazonAdsConnection'];

type Body<K extends keyof operations> = operations[K] extends {
  requestBody?: { content: { 'application/json': infer B } };
}
  ? B
  : never;
type Query<K extends keyof operations> = NonNullable<
  operations[K] extends { parameters: { query?: infer Q } } ? Q : never
>;
export type AdsEdit = Body<'sendAdsEdits'>['edits'][number];
export type AdsNewCampaign = Body<'createAdsCampaign'>;
export type AdsRuleInput = Body<'createAdsRule'>;
export type AdsRuleFields = Omit<AdsRuleInput, 'profile_id'>;
export type AdsRuleCondition = AdsRuleInput['conditions'][number];
export type AdsSettingsInput = Body<'putAdsSettings'>;
export type AdsImport = Body<'importAdsReport'>;
export type AdsListQuery = Query<'listAdsTargets'>;
export type AdsCampaignQuery = Query<'listAdsCampaigns'>;
export type AdsSort = NonNullable<AdsListQuery['sort']>;

/** A page of rows, as every list of the module answers it. */
export interface AdsPage<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  totalCapped: boolean;
}
/** A list with figures: what all its pages add up to, and how fresh that is. */
export interface AdsList<T> extends AdsPage<T> {
  range: { from: string; to: string };
  before_range: { from: string; to: string };
  totals: { metrics: AdsMetrics; before: AdsMetrics; provisional: boolean };
  freshness: AdsFreshness | null;
}
export interface AdsSuggestions extends AdsPage<AdsNegativeSuggestion> {
  range: { from: string; to: string };
  min_spend_pence: number;
  freshness: AdsFreshness | null;
}

/** An answer that is not 2xx, with its status. */
export class AdsError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`advertising ${String(status)}`);
    this.status = status;
  }
}
async function read<T>(call: Promise<{ data?: unknown; response: Response }>): Promise<T> {
  const { data, response } = await call;
  if (!response.ok) throw new AdsError(response.status);
  return data as T;
}
const items = async <T>(call: Promise<{ data?: unknown; response: Response }>) =>
  (await read<{ items: T[] }>(call)).items;

export const adsApi = {
  profiles: (company_id?: string) =>
    items<AdsProfile>(
      api.GET('/advertising/profiles', { params: { query: defined({ company_id }) } }),
    ),
  summary: (query: Query<'getAdsSummary'>) =>
    read<AdsSummary>(api.GET('/advertising/summary', { params: { query } })),
  campaigns: (query: AdsCampaignQuery) =>
    read<AdsList<AdsCampaignRow>>(api.GET('/advertising/campaigns', { params: { query } })),
  campaign: (campaignId: string) =>
    read<AdsCampaign>(
      api.GET('/advertising/campaigns/{campaignId}', { params: { path: { campaignId } } }),
    ),
  adGroups: (query: Query<'listAdsAdGroups'>) =>
    read<AdsList<AdsAdGroupRow>>(api.GET('/advertising/ad-groups', { params: { query } })),
  targets: (query: AdsListQuery) =>
    read<AdsList<AdsTargetRow>>(api.GET('/advertising/targets', { params: { query } })),
  searchTerms: (query: AdsListQuery) =>
    read<AdsList<AdsSearchTermRow>>(api.GET('/advertising/search-terms', { params: { query } })),
  products: (query: AdsListQuery) =>
    read<AdsList<AdsProductRow>>(api.GET('/advertising/products', { params: { query } })),
  negatives: (query: Query<'listAdsNegatives'>) =>
    read<AdsPage<AdsNegative>>(api.GET('/advertising/negatives', { params: { query } })),

  preview: async (edits: AdsEdit[]) =>
    reply<AdsEditPreview>(
      api.POST('/advertising/changes/preview', { headers: await csrfHeaders(), body: { edits } }),
    ),
  send: async (edits: AdsEdit[], confirmed: boolean) =>
    reply<AdsEditsQueued>(
      api.POST('/advertising/changes', {
        headers: await csrfHeaders(),
        body: { edits, confirmed },
      }),
    ),
  changes: (query: Query<'listAdsChanges'>) =>
    read<AdsPage<AdsChange>>(api.GET('/advertising/changes', { params: { query } })),

  listings: (query: Query<'listAdsListings'>) =>
    read<AdsPage<AdsListing>>(api.GET('/advertising/listings', { params: { query } })),
  createCampaign: async (body: AdsNewCampaign) =>
    reply<AdsCampaignDraft>(
      api.POST('/advertising/campaigns', { headers: await csrfHeaders(), body }),
    ),
  /** The new campaigns that are not finished: being made, or stopped. */
  drafts: (query: Query<'listAdsCampaignDrafts'>) =>
    read<AdsPage<AdsCampaignDraft>>(api.GET('/advertising/campaign-drafts', { params: { query } })),
  draft: (draftId: string) =>
    read<AdsCampaignDraft>(
      api.GET('/advertising/campaign-drafts/{draftId}', { params: { path: { draftId } } }),
    ),
  resumeDraft: async (draftId: string) =>
    reply<AdsCampaignDraft>(
      api.POST('/advertising/campaign-drafts/{draftId}/resume', {
        params: { path: { draftId } },
        headers: await csrfHeaders(),
      }),
    ),

  suggestions: (query: Query<'listAdsNegativeSuggestions'>) =>
    read<AdsSuggestions>(api.GET('/advertising/negative-suggestions', { params: { query } })),
  settings: () => read<AdsSettings>(api.GET('/advertising/settings')),
  saveSettings: async (body: AdsSettingsInput) =>
    reply<AdsSettings>(api.PUT('/advertising/settings', { headers: await csrfHeaders(), body })),
  importReport: async (body: AdsImport) =>
    reply<AdsCsvReport>(
      api.POST('/advertising/reports/import', { headers: await csrfHeaders(), body }),
    ),

  rules: (query: { company_id?: string; profile_id?: string }) =>
    items<AdsRule>(api.GET('/advertising/rules', { params: { query } })),
  createRule: async (body: AdsRuleInput) =>
    reply<AdsRule>(api.POST('/advertising/rules', { headers: await csrfHeaders(), body })),
  updateRule: async (ruleId: string, body: AdsRuleFields & { expected_version: number }) =>
    reply<AdsRule>(
      api.PUT('/advertising/rules/{ruleId}', {
        params: { path: { ruleId } },
        headers: await csrfHeaders(),
        body,
      }),
    ),
  deleteRule: async (ruleId: string): Promise<ApiReply<undefined>> =>
    reply<undefined>(
      api.DELETE('/advertising/rules/{ruleId}', {
        params: { path: { ruleId } },
        headers: await csrfHeaders(),
      }),
    ),
  orderRules: async (profile_id: string, rule_ids: string[]) =>
    reply<{ items: AdsRule[] }>(
      api.PUT('/advertising/rules/order', {
        headers: await csrfHeaders(),
        body: { profile_id, rule_ids },
      }),
    ),
  switchRule: async (ruleId: string, on: boolean, expected_version: number) =>
    reply<AdsRule>(
      api.PUT('/advertising/rules/{ruleId}/on', {
        params: { path: { ruleId } },
        headers: await csrfHeaders(),
        body: { on, expected_version },
      }),
    ),
  dryRun: async (ruleId: string, expected_version: number) =>
    reply<AdsRuleRun>(
      api.POST('/advertising/rules/{ruleId}/dry-run', {
        params: { path: { ruleId } },
        headers: await csrfHeaders(),
        body: { expected_version },
      }),
    ),
  runs: (query: Query<'listAdsRuleRuns'>) =>
    read<AdsPage<AdsRuleRun>>(api.GET('/advertising/rule-runs', { params: { query } })),
  run: (runId: string, page: number, limit: number) =>
    read<AdsRunDetail>(
      api.GET('/advertising/rule-runs/{runId}', {
        params: { path: { runId }, query: { page, limit } },
      }),
    ),
};
export type AdsRunDetail =
  operations['getAdsRuleRun']['responses'][200]['content']['application/json'];

export const amazonAdsApi = {
  connect: async (body: Body<'connectAmazonAds'>) =>
    reply<{ redirect_url: string }>(
      api.POST('/connections/amazon-ads', { headers: await csrfHeaders(), body }),
    ),
  get: (accountId: string) =>
    read<AmazonAdsConnection>(
      api.GET('/connections/{accountId}/amazon-ads', { params: { path: { accountId } } }),
    ),
  refresh: async (accountId: string) =>
    reply<AmazonAdsConnection>(
      api.POST('/connections/{accountId}/amazon-ads/profiles/refresh', {
        params: { path: { accountId } },
        headers: await csrfHeaders(),
      }),
    ),
  setProfiles: async (accountId: string, body: Body<'setAmazonAdsProfiles'>) =>
    reply<AmazonAdsConnection>(
      api.PUT('/connections/{accountId}/amazon-ads/profiles', {
        params: { path: { accountId } },
        headers: await csrfHeaders(),
        body,
      }),
    ),
};
