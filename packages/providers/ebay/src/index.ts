/**
 * Provider adapter for eBay. Only packages/providers may call provider APIs (invariant 10).
 */
export const PACKAGE_NAME = '@omnibridge/provider-ebay';
export {
  challengeResponse,
  EbayBudgetExhausted,
  EbayKeyFetchThrottled,
  EbayKeyNotFound,
  ebayPublicKeyFetcher,
  isVerificationToken,
  PublicKeyCache,
  verifyNotification,
  type EbayApiOptions,
  type EbayKeyReadApi,
  type PublicKeySource,
} from './account-deletion.ts';
export {
  createEbayAdapter,
  EBAY_APIS,
  EBAY_BULK_MAX,
  EBAY_CARRIER_CODES,
  EBAY_USER_SCOPES,
  EbayOrdersV1,
  parseEbayOrderPage,
  parseEbayOrders,
  ebayOrderStream,
  type EbayAdapterOptions,
  type EbayRate,
  type EbayShippingFulfilment,
} from './adapter.ts';
export {
  EBAY_MESSAGE_PAGE,
  type EbayConversation,
  type EbayMessage,
  type EbayMessagesApi,
} from './messages.ts';
export {
  EBAY_FEEDBACK_PAGE,
  type EbayFeedback,
  type EbayFeedbackApi,
  type EbayFeedbackCounts,
} from './feedback.ts';
export {
  EBAY_STANDARDS_PARSER,
  type EbayStandards,
  type EbayStandardsApi,
  type EbayStandardsFigure,
} from './standards.ts';
export {
  EBAY_FINANCE_MAX,
  parseEbayPayouts,
  parseEbayTransactions,
  type EbayFinancesApi,
} from './finances.ts';
export type { EbaySellerIdApi } from './seller-id.ts';
export { EbaySigningKey, type EbaySigningKeyApi } from './signing.ts';
