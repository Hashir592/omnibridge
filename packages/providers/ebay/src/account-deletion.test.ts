import { describe, expect, it, vi } from 'vitest';
import {
  challengeResponse,
  EbayBudgetExhausted,
  EbayKeyFetchThrottled,
  EbayKeyNotFound,
  ebayPublicKeyFetcher,
  isVerificationToken,
  PublicKeyCache,
  verifyNotification,
} from './account-deletion.ts';
import { EBAY_SDK_SAMPLE } from './sample.ts';

const SAMPLE = EBAY_SDK_SAMPLE;

const keyOf = (kid: string) =>
  Promise.resolve(kid === SAMPLE.kid ? SAMPLE.key : Promise.reject(new Error('unknown kid')));

describe('eBay marketplace account deletion (EBAY-2)', () => {
  it("[EBAY-2] challenge hash matches eBay's sample", () => {
    // The inputs of the challenge test in eBay's SDK; the hash is SHA-256 hex of
    // challengeCode + verificationToken + endpoint, in that order.
    expect(
      challengeResponse(
        '71745723-d031-455c-bfa5-f90d11b4f20a',
        '71745723-d031-455c-bfa5-f90d11b4f20a',
        'http://www.testendpoint.com/webhook',
      ),
    ).toBe('048de9ffd0e35021fefc0388d5c52e0f475324f582f3778ca81a53354ccbbc97');
  });

  it('[EBAY-2] the verification token is 32 to 80 letters, digits, _ or -', () => {
    expect(isVerificationToken('a'.repeat(32))).toBe(true);
    expect(isVerificationToken('A1_-'.repeat(20))).toBe(true);
    expect(isVerificationToken('a'.repeat(31))).toBe(false);
    expect(isVerificationToken('a'.repeat(81))).toBe(false);
    expect(isVerificationToken(`${'a'.repeat(32)}!`)).toBe(false);
  });

  it("[EBAY-2] eBay's signed sample verifies; a changed message or header does not", async () => {
    expect(await verifyNotification(SAMPLE.message, SAMPLE.signature, keyOf)).toBe(true);
    const changed = {
      ...SAMPLE.message,
      notification: { ...SAMPLE.message.notification, publishAttemptCount: 2 },
    };
    expect(await verifyNotification(changed, SAMPLE.signature, keyOf)).toBe(false);
    expect(await verifyNotification(SAMPLE.message, undefined, keyOf)).toBe(false);
    expect(await verifyNotification(SAMPLE.message, 'not base64 json', keyOf)).toBe(false);
    const otherKid = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(SAMPLE.signature, 'base64').toString()),
        kid: 'x',
      }),
    ).toString('base64');
    // A key that cannot be fetched is not a bad signature: it rejects, so the caller answers 5xx.
    await expect(verifyNotification(SAMPLE.message, otherKid, keyOf)).rejects.toThrow(
      /unknown kid/,
    );
  });

  it('[EBAY-2] public keys are cached per kid for an hour', async () => {
    let now = 0;
    const fetchKey = vi.fn(keyOf);
    const cache = new PublicKeyCache(fetchKey, () => now);
    expect(await cache.get(SAMPLE.kid)).toBe(SAMPLE.key);
    now += 59 * 60_000;
    await cache.get(SAMPLE.kid);
    expect(fetchKey).toHaveBeenCalledTimes(1);
    now += 2 * 60_000;
    await cache.get(SAMPLE.kid);
    expect(fetchKey).toHaveBeenCalledTimes(2);
  });

  it('[EBAY-2] notices arriving together share one key fetch', async () => {
    const fetchKey = vi.fn(
      (kid: string) =>
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve(`key-${kid}`);
          }, 20);
        }),
    );
    const cache = new PublicKeyCache(fetchKey);
    const keys = await Promise.all(Array.from({ length: 10 }, () => cache.get('k1')));
    expect(new Set(keys)).toEqual(new Set(['key-k1']));
    expect(fetchKey).toHaveBeenCalledTimes(1);
  });

  it('[EBAY-2] the key fetcher takes an application token, then reads the key for the kid', async () => {
    const calls: string[] = [];
    const fake = vi.fn((url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u.endsWith('/identity/v1/oauth2/token')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers.authorization).toMatch(/^Basic /);
        return Promise.resolve(Response.json({ access_token: 'app-token', expires_in: 7200 }));
      }
      return Promise.resolve(
        Response.json({ algorithm: 'ECDSA', digest: 'SHA1', key: SAMPLE.key }),
      );
    });
    const fetchKey = ebayPublicKeyFetcher({
      apiBase: 'http://provider-mocks:8080/ebay',
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      budget: () => true,
      fetch: fake as typeof fetch,
    });
    expect(await fetchKey(SAMPLE.kid)).toBe(SAMPLE.key);
    await fetchKey(SAMPLE.kid);
    expect(calls).toEqual([
      'POST http://provider-mocks:8080/ebay/identity/v1/oauth2/token',
      `GET http://provider-mocks:8080/ebay/commerce/notification/v1/public_key/${SAMPLE.kid}`,
      `GET http://provider-mocks:8080/ebay/commerce/notification/v1/public_key/${SAMPLE.kid}`,
    ]);
  });

  // ADR-058
  it('[RL-2][EBAY-2] each call is counted before it is sent; a spent budget sends nothing', async () => {
    const fake = vi.fn((url: string | URL) =>
      Promise.resolve(
        String(url).endsWith('/oauth2/token')
          ? Response.json({ access_token: 'app-token', expires_in: 7200 })
          : Response.json({ key: SAMPLE.key }),
      ),
    );
    const counted: string[] = [];
    let keyReadsLeft = 1;
    const fetchKey = ebayPublicKeyFetcher({
      apiBase: 'http://provider-mocks:8080/ebay',
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      budget: (api) => {
        counted.push(api);
        if (api !== 'notification.public_key') return true;
        keyReadsLeft -= 1;
        return keyReadsLeft >= 0;
      },
      fetch: fake as typeof fetch,
    });
    expect(await fetchKey(SAMPLE.kid)).toBe(SAMPLE.key);
    expect(counted).toEqual(['identity.app_token', 'notification.public_key']);
    expect(fake).toHaveBeenCalledTimes(2);
    await expect(fetchKey(SAMPLE.kid)).rejects.toBeInstanceOf(EbayBudgetExhausted);
    // Refused before sending: no third request went out.
    expect(fake).toHaveBeenCalledTimes(2);
  });
});

// A-003 (ADR-069): forged notices must not spend the eBay budget.
describe('eBay key cache under forged key ids (A-003)', () => {
  const notFound = () => Promise.reject(new EbayKeyNotFound());

  it('[EBAY-2] a kid eBay does not know is a bad signature, remembered for an hour', async () => {
    let now = 0;
    const fetchKey = vi.fn(notFound);
    const cache = new PublicKeyCache(fetchKey, () => now);
    const forged = Buffer.from(
      JSON.stringify({
        ...(JSON.parse(Buffer.from(SAMPLE.signature, 'base64').toString()) as object),
        kid: 'forged',
      }),
    ).toString('base64');
    expect(await verifyNotification(SAMPLE.message, forged, cache.get)).toBe(false);
    expect(await verifyNotification(SAMPLE.message, forged, cache.get)).toBe(false);
    expect(fetchKey).toHaveBeenCalledTimes(1);
    now += 61 * 60_000;
    expect(await verifyNotification(SAMPLE.message, forged, cache.get)).toBe(false);
    expect(fetchKey).toHaveBeenCalledTimes(2);
  });

  it('[EBAY-2] a kid that is not a plain id is refused with no fetch', async () => {
    const fetchKey = vi.fn(keyOf);
    const odd = Buffer.from(
      JSON.stringify({
        ...(JSON.parse(Buffer.from(SAMPLE.signature, 'base64').toString()) as object),
        kid: `../${'x'.repeat(200)}`,
      }),
    ).toString('base64');
    expect(await verifyNotification(SAMPLE.message, odd, fetchKey)).toBe(false);
    expect(fetchKey).not.toHaveBeenCalled();
  });

  it('[EBAY-2] at most 5 uncached fetches a minute in total; beforeFetch runs before each', async () => {
    let now = 0;
    const fetchKey = vi.fn(notFound);
    const cache = new PublicKeyCache(fetchKey, () => now);
    const before = vi.fn();
    for (let i = 0; i < 5; i += 1) {
      await expect(cache.get(`k${String(i)}`, before)).rejects.toBeInstanceOf(EbayKeyNotFound);
    }
    await expect(cache.get('k5', before)).rejects.toBeInstanceOf(EbayKeyFetchThrottled);
    expect(fetchKey).toHaveBeenCalledTimes(5);
    expect(before).toHaveBeenCalledTimes(5);
    now += 60_000;
    await expect(cache.get('k5', before)).rejects.toBeInstanceOf(EbayKeyNotFound);
    expect(fetchKey).toHaveBeenCalledTimes(6);
  });

  it('[EBAY-2] a beforeFetch that throws stops the fetch', async () => {
    const fetchKey = vi.fn(keyOf);
    const cache = new PublicKeyCache(fetchKey);
    await expect(
      cache.get(SAMPLE.kid, () => {
        throw new Error('rate limited');
      }),
    ).rejects.toThrow('rate limited');
    expect(fetchKey).not.toHaveBeenCalled();
  });

  it('[EBAY-2][DP-8] an answer that is not JSON never reaches the error with its text', async () => {
    const answers = [Response.json({ access_token: 'app-token', expires_in: 7200 })];
    const fetchKey = ebayPublicKeyFetcher({
      apiBase: 'http://provider-mocks:8080/ebay',
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-secret',
      budget: () => true,
      fetch: () =>
        Promise.resolve(answers.shift() ?? new Response('PIIMARK-provider text', { status: 200 })),
    });
    const err = await fetchKey('k').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain('PIIMARK');
  });

  it('[EBAY-2] the fetcher reports 404 as an unknown kid, 5xx as an outage', async () => {
    const fake = (status: number) => (url: string | URL) =>
      Promise.resolve(
        String(url).endsWith('/oauth2/token')
          ? Response.json({ access_token: 'app-token', expires_in: 7200 })
          : new Response(null, { status }),
      );
    const fetcher = (status: number) =>
      ebayPublicKeyFetcher({
        apiBase: 'http://provider-mocks:8080/ebay',
        clientId: 'synthetic-client',
        clientSecret: 'synthetic-secret',
        budget: () => true,
        fetch: fake(status) as typeof fetch,
      });
    await expect(fetcher(404)('k')).rejects.toBeInstanceOf(EbayKeyNotFound);
    // A 400 may be our own request's fault: an error (eBay retries), never a cached unknown kid.
    await expect(fetcher(400)('k')).rejects.not.toBeInstanceOf(EbayKeyNotFound);
    await expect(fetcher(503)('k')).rejects.not.toBeInstanceOf(EbayKeyNotFound);
  });

  it("[EBAY-2] while a flood holds the fetch cap, eBay's known key is used past its hour, not refused", async () => {
    let now = 0;
    const fetchKey = vi.fn((kid: string) =>
      kid === SAMPLE.kid ? Promise.resolve(SAMPLE.key) : Promise.reject(new EbayKeyNotFound()),
    );
    const cache = new PublicKeyCache(fetchKey, () => now);
    expect(await cache.get(SAMPLE.kid)).toBe(SAMPLE.key);
    now += 61 * 60_000; // the key's hour is over
    for (let i = 0; i < 5; i += 1) {
      await expect(cache.get(`junk-${String(i)}`)).rejects.toBeInstanceOf(EbayKeyNotFound);
    }
    expect(await cache.get(SAMPLE.kid)).toBe(SAMPLE.key);
    expect(fetchKey).toHaveBeenCalledTimes(6);
    now += 60_000; // a free slot: the key is fetched again
    expect(await cache.get(SAMPLE.kid)).toBe(SAMPLE.key);
    expect(fetchKey).toHaveBeenCalledTimes(7);
  });
});
