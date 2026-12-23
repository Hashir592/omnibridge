/** The UK marketplace id (SP-API EU region). */
export const UK_MARKETPLACE_ID = 'A1F83G8C2ARO7P';

/** The operations used, under the names the governor and the usage rows know them by (RL-1, RL-5). */
export const AMAZON_APIS = {
  lwa: 'lwa.token',
  participations: 'sellers.getMarketplaceParticipations',
  orders: 'orders.searchOrders',
  getOrder: 'orders.getOrder',
  confirmShipment: 'orders.confirmShipment',
  listingsSearch: 'listings.searchListingsItems',
  listings: 'listings.patchListingsItem',
  createReport: 'reports.createReport',
  getReport: 'reports.getReport',
  getReportDocument: 'reports.getReportDocument',
  /** The next rows of a report document that is already open: not an SP-API call. */
  reportRows: 'reports.rows',
  createFeedDocument: 'feeds.createFeedDocument',
  /** The feed's contents, to the link Amazon signed: not an SP-API call. */
  uploadFeed: 'feeds.upload',
  createFeed: 'feeds.createFeed',
  getFeed: 'feeds.getFeed',
  getFeedDocument: 'feeds.getFeedDocument',
  /** The processing report, from the link Amazon signed: not an SP-API call. */
  downloadFeedResult: 'feeds.download',
  reviewActions: 'solicitations.getSolicitationActionsForOrder',
  askForReview: 'solicitations.createProductReviewAndSellerFeedbackSolicitation',
  transactions: 'finances.listTransactions',
  payouts: 'finances.listFinancialEventGroups',
} as const;
