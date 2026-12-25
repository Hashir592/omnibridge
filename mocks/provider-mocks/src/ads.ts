import { adsAccountRoutes, adsCaller } from './ads-account.ts';
import { adsCampaignRoutes } from './ads-campaigns.ts';
import { adsReportRoutes } from './ads-reports.ts';
import { lwaToken } from './amazon.ts';
import type { MockApp, ScenarioStore } from './scenarios.ts';

/*
 * Amazon Ads (T-1901 to T-1903), written from the wire notes and not from our adapter, so that
 * the two check each other:
 * - ads-account.ts: who calls, the profiles and the advertiser accounts;
 * - ads-campaigns.ts: campaigns, ad groups, ads and targets, read and changed;
 * - ads-reports.ts: the reports and their files; ads-data.ts: the IDs and the figures.
 * Where Amazon's documents are silent, a comment there says what the mock does.
 */
export function adsRoutes(app: MockApp, scenarios: ScenarioStore): void {
  lwaToken(app, scenarios, 'amazon_ads');
  const caller = adsCaller(scenarios);
  adsAccountRoutes(app, scenarios, caller);
  adsCampaignRoutes(app, scenarios, caller);
  adsReportRoutes(app, scenarios, caller);

  // The state write of M07 (Sponsored Products v3). It answers only; it changes nothing here.
  app.put<{ Body: { campaigns?: { campaignId?: string }[] } }>(
    '/amazon_ads/sp/campaigns',
    (request, reply) => {
      if (caller(request, reply, 'old') === undefined) return reply;
      const success = (request.body.campaigns ?? []).map((c, index) => ({
        campaignId: c.campaignId ?? '',
        index,
      }));
      return { campaigns: { success, error: [] } };
    },
  );
}
