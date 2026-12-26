import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  ADS_ADVERTISER_ACCOUNT,
  ADS_GERMAN_PROFILE,
  ADS_SECOND_ADVERTISER_ACCOUNT,
  ADS_SECOND_UK_PROFILE,
  ADS_UK_PROFILE,
} from './ads-data.ts';
import { accountOf, type MockApp, type ScenarioStore } from './scenarios.ts';

/** An answer's object as Amazon writes it, or a request's as it came. */
export type Raw = Record<string, unknown>;

export const isRaw = (v: unknown): v is Raw =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The value under a path of keys (an array's too: '0'), or undefined. */
export function dig(value: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>(
    (at, key) =>
      typeof at === 'object' && at !== null && Object.hasOwn(at, key)
        ? Reflect.get(at, key)
        : undefined,
    value,
  );
}

/** A whole-call error of v1. */
export const refuse = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ code, message });

/** The two families of Amazon Ads: each has its own client ID header and error body. */
const FAMILIES = {
  old: { clientId: 'amazon-advertising-api-clientid', message: 'details', busy: 'THROTTLED' },
  v1: { clientId: 'amazon-ads-clientid', message: 'message', busy: 'TOO_MANY_REQUESTS' },
} as const;

/** Who calls: the account the token was issued for, or undefined when a refusal was sent. */
export type AdsCaller = (
  request: FastifyRequest,
  reply: FastifyReply,
  family: keyof typeof FAMILIES,
) => string | undefined;

export function adsCaller(scenarios: ScenarioStore): AdsCaller {
  return (request, reply, family) => {
    const { clientId, message, busy } = FAMILIES[family];
    const given = request.headers.authorization;
    const account = given?.startsWith('Bearer ')
      ? accountOf('amazon_ads', given.slice('Bearer '.length))
      : undefined;
    if (
      account === undefined ||
      (request.headers[clientId] ?? '') === '' ||
      scenarios.on('amazon_ads', account, 'revoked')
    ) {
      void reply.code(401).send({ code: 'UNAUTHORIZED', [message]: 'Not authorized' });
      return undefined;
    }
    if (scenarios.take('amazon_ads', account, 'rate_limit_storm')) {
      void reply
        .code(429)
        .header('retry-after', '1')
        .send({ code: busy, [message]: 'Too many requests' });
      return undefined;
    }
    return account;
  };
}

const profile = (profileId: string, country: 'UK' | 'DE', sellerId: string, name: string) => ({
  profileId: Number(profileId),
  countryCode: country,
  currencyCode: country === 'UK' ? 'GBP' : 'EUR',
  dailyBudget: 999999999,
  timezone: country === 'UK' ? 'Europe/London' : 'Europe/Berlin',
  accountInfo: {
    marketplaceStringId: country === 'UK' ? 'A1F83G8C2ARO7P' : 'A1PA6795UKMFR9',
    id: sellerId,
    type: 'seller',
    name,
  },
});

const manyProfiles = (account: string) => account.includes('many-profiles');

/** The first is the seller of Amazon's consent page (server.ts), so the two connections match. */
export const adsProfiles = (account: string) => [
  profile(ADS_UK_PROFILE, 'UK', 'A1MOCKSELLER01', 'Mock Shop One'),
  ...(manyProfiles(account)
    ? [
        profile(ADS_GERMAN_PROFILE, 'DE', 'A1MOCKSELLER01', 'Mock Shop One'),
        profile(ADS_SECOND_UK_PROFILE, 'UK', 'A1MOCKSELLER02', 'Mock Shop Two'),
      ]
    : []),
];

const advertiserAccount = (id: string, name: string, alternateIds: readonly Raw[]) => ({
  advertiserAccountId: id,
  alternateIds,
  currencyCode: 'GBP',
  displayName: name,
  isGlobalAccount: id.startsWith('amzn1.ads-account.g.'),
  timeZoneIana: 'Europe/London',
});
const country = (countryCode: string, profileId: string) => ({
  countryCode,
  entityId: `ENTITYMOCK${profileId.slice(-4)}`,
  profileId,
});
const DSP = { dspAdvertiserId: '581500000000000001', region: 'EU' };

/** The advertiser accounts of a sign-in. Reports are asked for by their IDs. */
export function advertiserAccounts(scenarios: ScenarioStore, account: string, global: boolean) {
  if (scenarios.on('amazon_ads', account, 'ads_no_advertiser_account')) {
    // The seller has only an account of the older kind, which names no profile.
    return global
      ? []
      : [advertiserAccount('amzn1.ads1.aa1.gb.ENTITYMOCK7890', 'Mock Shop One', [DSP])];
  }
  if (!global) return [];
  return [
    advertiserAccount(ADS_ADVERTISER_ACCOUNT, 'Mock Shop One', [
      country('GB', ADS_UK_PROFILE),
      ...(manyProfiles(account) ? [country('DE', ADS_GERMAN_PROFILE)] : []),
      DSP,
    ]),
    ...(manyProfiles(account)
      ? [
          advertiserAccount(ADS_SECOND_ADVERTISER_ACCOUNT, 'Mock Shop Two', [
            country('GB', ADS_SECOND_UK_PROFILE),
          ]),
        ]
      : []),
  ];
}

/** ADS-2: the profiles and the advertiser accounts of a sign-in. */
export function adsAccountRoutes(app: MockApp, scenarios: ScenarioStore, caller: AdsCaller): void {
  app.get<{ Querystring: { accessLevel?: string } }>(
    '/amazon_ads/v2/profiles',
    (request, reply) => {
      const account = caller(request, reply, 'old');
      if (account === undefined) return reply;
      const access = request.query.accessLevel ?? 'edit';
      if (access !== 'edit' && access !== 'view') {
        return reply.code(400).send({ code: 'BAD_REQUEST', details: 'accessLevel' });
      }
      if (access === 'edit' && scenarios.on('amazon_ads', account, 'ads_view_only')) return [];
      return adsProfiles(account);
    },
  );

  app.post<{ Body: unknown }>(
    '/amazon_ads/adsApi/v1/query/advertiserAccounts',
    (request, reply) => {
      const account = caller(request, reply, 'v1');
      if (account === undefined) return reply;
      const wanted = dig(request.body, 'isGlobalAccountFilter', 'include') ?? [true];
      const max = dig(request.body, 'maxResults') ?? 100;
      if (!Array.isArray(wanted) || wanted.length !== 1 || typeof wanted[0] !== 'boolean') {
        return refuse(reply, 400, 'BAD_REQUEST', 'isGlobalAccountFilter');
      }
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 10 || max > 100) {
        return refuse(reply, 400, 'BAD_REQUEST', 'maxResults');
      }
      // Amazon may send an empty page that is not the last one, so the first always is.
      const token = `mock-accounts-2-${String(wanted[0])}`;
      const page = dig(request.body, 'nextToken');
      if (page === undefined) return { advertiserAccounts: [], nextToken: token };
      if (page !== token) return refuse(reply, 400, 'BAD_REQUEST', 'nextToken');
      return { advertiserAccounts: advertiserAccounts(scenarios, account, wanted[0]) };
    },
  );
}
