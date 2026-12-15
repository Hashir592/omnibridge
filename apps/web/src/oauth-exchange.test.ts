import { Secret } from '@omnibridge/crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEvriFlow, type SecretReader } from './oauth-exchange.ts';

describe('the Evri code flow reads its settings (EVRI-1)', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Live mode with a stubbed fetch: nothing leaves this process.
  it('[EVRI-1] in live mode the code goes to the spec’s host, with the client ID and secret from the app secrets', async () => {
    const calls: URL[] = [];
    vi.stubGlobal('fetch', (input: string | URL) => {
      calls.push(new URL(input));
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: 'synthetic-token' }), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    const read: string[] = [];
    const secrets: SecretReader = (name) => {
      read.push(name);
      return Promise.resolve(new Secret(`synthetic ${name}`));
    };
    const flow = createEvriFlow({ mode: 'live', secrets });
    await flow.exchange('synthetic-code');
    expect(calls.map((u) => u.origin)).toEqual(['https://api.myhermes.co.uk']);
    expect(calls[0]?.searchParams.get('client_id')).toBe('synthetic evri.client_id');
    expect(calls[0]?.searchParams.get('client_secret')).toBe('synthetic evri.client_secret');
    expect(read.sort()).toEqual(['evri.client_id', 'evri.client_secret']);
  });

  it('[EVRI-1] without the app secrets nothing is sent, and no built-in credential stands in', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const flow = createEvriFlow({ mode: 'live', secrets: () => Promise.resolve(undefined) });
    expect(await flow.authoriseUrl()).toBeUndefined();
    await expect(flow.exchange('synthetic-code')).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
