import type { ebayServiceRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));

/** M15 eBay messages, feedback and health (T-1502). The contract comes first; every call is off. */
export function ebayServiceHandlers(): Handlers<typeof ebayServiceRoutes> {
  return {
    listEbayConversations: notFound,
    viewEbayConversation: notFound,
    replyEbayConversation: notFound,
    updateEbayConversation: notFound,
    getReplyTemplates: unavailable,
    updateReplyTemplates: unavailable,
    listEbayFeedback: notFound,
    getEbayFeedbackCounts: notFound,
    replyEbayFeedback: notFound,
    getEbayHealth: notFound,
  };
}
