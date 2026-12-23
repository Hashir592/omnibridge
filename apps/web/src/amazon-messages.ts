import type { amazonMessageRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M18 Amazon buyer messages (T-1803, CS-6). The contract comes first; every call is off. */
export function amazonMessageHandlers(): Handlers<typeof amazonMessageRoutes> {
  return {
    listAmazonConversations: notFound,
    viewAmazonConversation: notFound,
    replyAmazonConversation: notFound,
    updateAmazonConversation: notFound,
    downloadAmazonAttachment: notFound,
    getAmazonMessaging: notFound,
    startAmazonMessaging: notFound,
    testAmazonMessaging: notFound,
  };
}
