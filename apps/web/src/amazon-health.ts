import type { amazonHealthRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));

/** M18 health, feedback and review requests (T-1802). The contract comes first; every call is off. */
export function amazonHealthHandlers(): Handlers<typeof amazonHealthRoutes> {
  return {
    getAmazonHealth: notFound,
    getAmazonThresholds: unavailable,
    updateAmazonThresholds: unavailable,
    listAmazonFeedback: notFound,
    getReviewRequests: notFound,
    updateReviewRequests: notFound,
  };
}
