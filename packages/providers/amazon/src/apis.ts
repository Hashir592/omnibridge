/** The UK marketplace id (SP-API EU region). */
export const UK_MARKETPLACE_ID = 'A1F83G8C2ARO7P';

/** The operations used, under the names the governor and the usage rows know them by (RL-1, RL-5). */
export const AMAZON_APIS = {
  lwa: 'lwa.token',
  participations: 'sellers.getMarketplaceParticipations',
  orders: 'orders.searchOrders',
  listingsSearch: 'listings.searchListingsItems',
  listings: 'listings.patchListingsItem',
  createReport: 'reports.createReport',
  getReport: 'reports.getReport',
  getReportDocument: 'reports.getReportDocument',
  /** The next rows of a report document that is already open: not an SP-API call. */
  reportRows: 'reports.rows',
} as const;
