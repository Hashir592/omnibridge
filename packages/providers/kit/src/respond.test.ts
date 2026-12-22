import { describe, expect, it } from 'vitest';
import { ProviderRejected } from './errors.ts';
import { readJson } from './respond.ts';

describe('reading a provider answer (INT-2)', () => {
  it('[INT-2][SEC-1] a 200 that is not JSON is refused as not_json, and nothing of the body reaches the error', async () => {
    const err = await readJson(
      'amazon',
      new Response('PIIMARK-body <html>', { status: 200 }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderRejected);
    expect(err).toMatchObject({ code: 'not_json' });
    expect(`${String(err)} ${String((err as Error).stack)}`).not.toContain('PIIMARK');
    expect((err as Error).cause).toBeUndefined();
  });

  it('[INT-2] an empty 200 reads as null, and JSON as its value', async () => {
    expect(await readJson('amazon', new Response('', { status: 200 }))).toBeNull();
    expect(await readJson('amazon', new Response('{"a":1}', { status: 200 }))).toEqual({ a: 1 });
  });
});
