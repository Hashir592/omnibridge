/**
 * Which shop signed in (EBAY-1, EBAY-4, ADR-123): eBay's own fixed ID of the user, from getUser of the
 * Identity API (commerce/identity/v1, eBay's OpenAPI file). The username is not it: a seller can change
 * that. The answer's address, phone and email are the seller's own and are never read.
 */
import {
  cleanId,
  defineParser,
  type AccessToken,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { bearer, ebayJson } from './call.ts';

export interface EbaySellerIdApi {
  /** The fixed ID of the user whose token this is. */
  sellerId(access: AccessToken): Promise<string>;
}

const UserV1 = defineParser('ebay', 'user', 1, z.object({ userId: cleanId(200) }));

export function ebaySellerId(http: ProviderHttp): EbaySellerIdApi {
  return {
    async sellerId(access) {
      const res = await http.request('ebay', {
        // eBay's path ends in a slash, and this API is on eBay's other host.
        url: new URL('commerce/identity/v1/user/', http.base('ebay', 'apiz')),
        headers: bearer(access),
      });
      return UserV1.parse(await ebayJson(res)).userId;
    },
  };
}
