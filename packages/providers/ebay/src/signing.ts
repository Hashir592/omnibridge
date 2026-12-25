/**
 * eBay's digital signature (EBAY-6, ADR-108 5): eBay asks UK sellers' apps to sign every Finances
 * call. The scheme is HTTP message signatures (RFC 9421) as eBay's own open-source SDKs write it,
 * with an Ed25519 key made by eBay's Key Management API. Node's own crypto, no dependency.
 * [Verify in testing]: that eBay takes these four parts for a call with a query.
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { Secret } from '@omnibridge/crypto';
import {
  defineParser,
  ProviderRejected,
  type AccessToken,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { bearer, ebayJson } from './call.ts';

const Base64 = z.string().regex(/^[A-Za-z0-9+/=\s]+$/);

/** createSigningKey, as eBay's spec. The private key comes in this answer only, never again. */
const SigningKeyV1 = defineParser(
  'ebay',
  'signing_key',
  1,
  z.object({
    signingKeyId: z.string().min(1).max(200),
    privateKey: Base64.max(4_000),
    jwe: z.string().min(1).max(4_000),
    /** Unix seconds. */
    expirationTime: z.number().int().positive(),
  }),
);

/** What the sealed app secret holds. */
const StoredKey = z.object({
  id: z.string().min(1),
  private_key: z.string().min(1),
  jwe: z.string().min(1),
  expires_at: z.iso.datetime(),
});

/** A key OmniBridge can sign with. The private part stays inside: it is never printed. */
export class EbaySigningKey {
  readonly #key: KeyObject;
  readonly jwe: string;
  readonly expiresAt: Date;

  private constructor(key: KeyObject, jwe: string, expiresAt: Date) {
    this.#key = key;
    this.jwe = jwe;
    this.expiresAt = expiresAt;
  }

  /** Opens the stored secret. The error never quotes what it was given. */
  static open(secret: Secret): EbaySigningKey {
    let raw: unknown;
    try {
      raw = JSON.parse(secret.reveal());
    } catch {
      throw new Error('The eBay signing key cannot be read');
    }
    const parsed = StoredKey.safeParse(raw);
    if (!parsed.success) throw new Error('The eBay signing key cannot be read');
    const { private_key, jwe, expires_at } = parsed.data;
    return new EbaySigningKey(privateKeyOf(private_key), jwe, new Date(expires_at));
  }

  /** The three headers of one call without a body. */
  headers(method: string, url: URL, at: Date): Record<string, string> {
    const params =
      `("x-ebay-signature-key" "@method" "@path" "@authority")` +
      `;created=${String(Math.floor(at.getTime() / 1000))}`;
    const base = [
      `"x-ebay-signature-key": ${this.jwe}`,
      `"@method": ${method}`,
      `"@path": ${url.pathname}`,
      `"@authority": ${url.host}`,
      `"@signature-params": ${params}`,
    ].join('\n');
    const signature = sign(undefined, Buffer.from(base, 'utf8'), this.#key).toString('base64');
    return {
      'x-ebay-signature-key': this.jwe,
      'signature-input': `sig1=${params}`,
      signature: `sig1=:${signature}:`,
    };
  }
}

/** eBay gives the key as PKCS #8 in base64, without PEM's first and last lines. */
function privateKeyOf(base64: string): KeyObject {
  try {
    const key = createPrivateKey({
      key: Buffer.from(base64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch {
    // Said below, without the cause: it could hold a part of the key.
  }
  throw new Error('The eBay signing key cannot be read');
}

export interface EbaySigningKeyApi {
  /** ADR-108 (5): makes a new Ed25519 key with an application token, ready to be sealed. */
  createSigningKey(app: AccessToken): Promise<{ secret: Secret; expiresAt: Date }>;
}

export function ebaySigningKeys(http: ProviderHttp): EbaySigningKeyApi {
  return {
    async createSigningKey(app) {
      const res = await http.request('ebay', {
        url: new URL('developer/key_management/v1/signing_key', http.base('ebay', 'apiz')),
        method: 'POST',
        headers: { ...bearer(app), 'content-type': 'application/json' },
        body: JSON.stringify({ signingKeyCipher: 'ED25519' }),
      });
      // The client ID and secret worked a moment ago: a 403 here is the keyset (disabled, for
      // example), not the credentials.
      if (res.status === 403) {
        await res.body?.cancel();
        throw new ProviderRejected('ebay', 'http_403');
      }
      const key = SigningKeyV1.parse(await ebayJson(res));
      const expiresAt = new Date(key.expirationTime * 1000);
      const secret = new Secret(
        JSON.stringify({
          id: key.signingKeyId,
          private_key: key.privateKey,
          jwe: key.jwe,
          expires_at: expiresAt.toISOString(),
        }),
      );
      // A key that cannot sign is refused now, not at the first read.
      try {
        EbaySigningKey.open(secret);
      } catch {
        throw new ProviderRejected('ebay', 'signing_key_unusable');
      }
      return { secret, expiresAt };
    },
  };
}
