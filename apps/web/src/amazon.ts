import type { amazonRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));

/** M18 Amazon core (T-1801). The contract comes first, so S2 can build on it; every call is off. */
export function amazonHandlers(): Handlers<typeof amazonRoutes> {
  return {
    connectAmazon: notFound,
    getAmazonConnection: notFound,
    amazonConnectLogin: unavailable,
    amazonConnectCallback: unavailable,
    getAmazonApp: unavailable,
  };
}
