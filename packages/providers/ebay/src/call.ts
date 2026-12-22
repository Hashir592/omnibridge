import { RateLimited, readJson, type AccessToken } from '@omnibridge/provider-kit';

/** The seller's OAuth token as eBay's REST APIs take it. */
export const bearer = (t: AccessToken) => ({ authorization: `Bearer ${t.token.reveal()}` });

/** A REST answer's JSON. eBay's 429 means the day's budget is spent (RL-3): never retried. */
export async function ebayJson(res: Response): Promise<unknown> {
  if (res.status === 429) {
    await res.body?.cancel();
    throw new RateLimited('ebay', { daily: true });
  }
  return readJson('ebay', res);
}
