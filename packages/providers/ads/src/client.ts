/* The one way this package calls the Amazon Ads API: one request, with the headers its family wants. */
import type { Secret } from '@omnibridge/crypto';
import {
  ProviderRejected,
  ProviderUnavailable,
  readJson,
  type AccessToken,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { CLIENT_ID_HEADER, PROFILE_HEADER, type AdsApiFamily } from './names.ts';
import { ADS_REPORT_REFUSALS } from './types.ts';
import { quoteIds } from './values.ts';

/** Amazon says a normal call can take 30 seconds, so the kit's 15 would cut good answers off. */
const CALL_TIMEOUT_MS = 45_000;

export interface AdsCall {
  readonly family: AdsApiFamily;
  readonly path: string;
  readonly profileId?: string;
  /** Sent as JSON by POST; without it the call is a GET. */
  readonly body?: unknown;
}

export type AdsClient = (token: AccessToken, call: AdsCall) => Promise<Response>;

export function createAdsClient(options: { http: ProviderHttp; clientId: Secret }): AdsClient {
  const api = options.http.base('amazon_ads', 'api');
  return (token, call) =>
    options.http.request('amazon_ads', {
      url: new URL(call.path, api),
      headers: {
        authorization: `Bearer ${token.token.reveal()}`,
        [CLIENT_ID_HEADER[call.family]]: options.clientId.reveal(),
        accept: 'application/json',
        ...(call.profileId === undefined ? {} : { [PROFILE_HEADER]: call.profileId }),
        ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(call.body === undefined ? {} : { method: 'POST', body: JSON.stringify(call.body) }),
      timeoutMs: CALL_TIMEOUT_MS,
    });
}

/**
 * The same client for edits (AD-2). A 403 there means this user may not edit; as AuthFailed it
 * would end a sign-in that still works.
 */
export const forEdits =
  (client: AdsClient): AdsClient =>
  async (token, call) => {
    const res = await client(token, call);
    if (res.status !== 403) return res;
    await res.body?.cancel();
    throw new ProviderRejected('amazon_ads', ADS_REPORT_REFUSALS.noAccess);
  };

/** The kit's reading of an answer, with every ID kept as text to its last digit. */
export async function readAdsJson(res: Response): Promise<unknown> {
  if (!res.ok) return readJson('amazon_ads', res);
  let text: string;
  try {
    text = await res.text();
  } catch {
    // The connection broke, or the time ran out, while the answer came in.
    throw new ProviderUnavailable('amazon_ads');
  }
  return readJson('amazon_ads', new Response(quoteIds(text)));
}
