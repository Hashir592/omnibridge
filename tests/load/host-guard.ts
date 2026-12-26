/*
 * The load test may only ever talk to the stack beside it (CLAUDE.md "Never", invariant 17). The
 * shell script, the helper (cli.ts) and the k6 script all ask this file before any request. k6 has
 * no `URL`, so this file has its own strict reader and imports nothing.
 */

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'] as const;

/** Services of infra/compose/compose.yaml and compose.dev.yaml, as other containers call them. */
export const COMPOSE_HOSTS = [
  'web',
  'worker',
  'pii-vault',
  'site',
  'caddy',
  'provider-mocks',
  'mailpit',
  'db-main',
  'db-pii',
] as const;

const ALLOWED: ReadonlySet<string> = new Set([...LOOPBACK, ...COMPOSE_HOSTS]);

/** `http(s)://host[:port][/path]` and nothing else: no user, no backslash, no space. */
const LOCAL_URL = /^https?:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?(?:\/[^\s\\]*)?$/i;

/** The host of an address, in small letters; undefined when it is not a plain http(s) address. */
export function hostOf(url: string): string | undefined {
  return LOCAL_URL.exec(url)?.[1]?.toLowerCase();
}

/** Gives the address back when it stays on this stack, and throws when it does not. */
export function assertLocalTarget(url: string): string {
  const host = hostOf(url);
  if (host === undefined || !ALLOWED.has(host)) {
    throw new Error(
      `load test: refused, ${host ?? 'the address'} is not localhost or a service of this stack`,
    );
  }
  return url;
}

/** Provider calls must end at provider-mocks: the mode is `mock`, said out loud, and it is local. */
export function assertMockProviders(mode: string | undefined, mocksUrl: string | undefined): void {
  if (mode !== 'mock') {
    throw new Error('load test: refused, PROVIDER_MODE of web and worker must be mock');
  }
  assertLocalTarget(mocksUrl ?? '');
}

/** What the databases hold before anything is written. */
export interface StackContents {
  /** Left by an earlier load test; they are removed first. */
  own: number;
  /** The dev seed's workspace. */
  devSeed: number;
  /** Anybody else's. */
  other: number;
  /** Stored marketplace credentials that are not for the mocks. */
  realCredentials: number;
}

/** Why this stack must not be loaded; undefined when it may be. */
export function whyNotThisStack(stack: StackContents, server: boolean): string | undefined {
  const counts = [stack.own, stack.devSeed, stack.other, stack.realCredentials];
  // A count that could not be read is not a zero.
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return 'could not read what the database holds';
  }
  if (stack.other > 0) {
    return `it holds ${String(stack.other)} workspace(s) that neither the load test nor the dev seed made`;
  }
  if (stack.realCredentials > 0) return 'it holds marketplace credentials that are not for mocks';
  if (stack.devSeed === 0 && !server) {
    return 'it has no dev seed, so it is not a dev stack; on the empty server add --server';
  }
  return undefined;
}
