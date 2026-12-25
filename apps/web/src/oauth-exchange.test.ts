import { Secret } from '@omnibridge/crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createEvriFlow, missingConnectSettings, type SecretReader } from './oauth-exchange.ts';

describe('the settings connecting a seller needs (F-M18-messages-01)', () => {
  it('[AMZ-5][AMZ-6][EBAY-3] in live mode a missing or empty one is named; the mocks need none', () => {
    const both = ['AMAZON_APPLICATION_ID', 'EBAY_RUNAME'];
    expect(missingConnectSettings('live', {})).toEqual(both);
    expect(missingConnectSettings('live', { AMAZON_APPLICATION_ID: ' ', EBAY_RUNAME: '' })).toEqual(
      both,
    );
    const set = { AMAZON_APPLICATION_ID: 'amzn1.sp.solution.example', EBAY_RUNAME: 'Example-Ru' };
    expect(missingConnectSettings('live', { ...set, EBAY_RUNAME: undefined })).toEqual([
      'EBAY_RUNAME',
    ]);
    expect(missingConnectSettings('live', set)).toEqual([]);
    expect(missingConnectSettings('mock', {})).toEqual([]);
  });

  it('[AMZ-6][EBAY-3] the deploy file gives web both, and each runbook names its own', () => {
    const file = (path: string) =>
      readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const web =
      /\n {2}web:\n[\s\S]*?\n\n {2}\S/.exec(file('infra/compose/compose.yaml'))?.[0] ?? '';
    expect(web).toContain('AMAZON_APPLICATION_ID: ${AMAZON_APPLICATION_ID:-}');
    expect(web).toContain('EBAY_RUNAME: ${EBAY_RUNAME:-}');
    expect(file('docs/ops/runbooks/amazon.md')).toContain('`AMAZON_APPLICATION_ID`');
    expect(file('docs/ops/runbooks/ebay.md')).toContain('`EBAY_RUNAME`');
  });
});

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
