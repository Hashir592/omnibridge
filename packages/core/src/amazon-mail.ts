/*
 * CS-6 (client-changes-20261112 C6): the addresses of Amazon's buyer messages. Each Amazon account
 * has an inbound address of its own at one mailbox; the buyer is an anonymous address at Amazon.
 */

/** The mailbox, and the approved sender a seller adds in Seller Central. */
export const AMAZON_MESSAGES_ADDRESS = 'amazon-msg@omnibridge.co.uk';
/** The only domain a buyer message comes from, and the only one a reply may go to. */
export const AMAZON_RELAY_DOMAIN = 'marketplace.amazon.co.uk';

const [LOCAL = '', DOMAIN = ''] = AMAZON_MESSAGES_ADDRESS.split('@');

/** 128 random bits, as 32 hex digits: an address survives being changed to lower case. */
export const isAmazonMessagesToken = (token: string): boolean => /^[0-9a-f]{32}$/.test(token);

export const amazonInboundAddress = (token: string): string => `${LOCAL}+${token}@${DOMAIN}`;

/** The tokens of the inbound addresses in a header's text, each once. */
export function amazonTokensIn(text: string): string[] {
  const address = new RegExp(
    `(?<![A-Za-z0-9.+_-])${LOCAL}\\+([0-9a-f]{32})@${DOMAIN.replaceAll('.', '\\.')}(?![A-Za-z0-9.-])`,
    'gi',
  );
  return [...new Set([...text.matchAll(address)].map((m) => (m[1] ?? '').toLowerCase()))];
}

/** A buyer's anonymous address at Amazon: plain, and at the relay domain itself. */
export function isAmazonRelayAddress(address: string): boolean {
  const [local = '', domain, ...rest] = address.split('@');
  return (
    rest.length === 0 &&
    domain?.toLowerCase() === AMAZON_RELAY_DOMAIN &&
    /^[A-Za-z0-9+_.-]{1,64}$/.test(local)
  );
}
