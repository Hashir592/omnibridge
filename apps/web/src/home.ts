import type { homeRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M20 Home (T-2002). The contract comes first; every call is off. */
export function homeHandlers(): Handlers<typeof homeRoutes> {
  return {
    getHome: notFound,
    listHomeOrders: notFound,
  };
}
