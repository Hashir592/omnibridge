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
