import { describe, expect, it } from 'vitest';
import { readRepoFile } from './helpers.ts';

describe('runbooks that an alert names', () => {
  it('[EVRI-7] the runbook in the lost Evri sign-in alert exists and has the steps and contacts', () => {
    const path = /docs\/ops\/runbooks\/[\w-]+\.md/.exec(
      readRepoFile('apps/worker/src/labels.ts'),
    )?.[0];
    expect(path).toBe('docs/ops/runbooks/evri.md');
    const runbook = readRepoFile('docs/ops/runbooks/evri.md');
    expect(runbook).toMatch(/Needs re-authorisation/);
    expect(runbook).toMatch(/evriclientdesk@evri\.com/);
  });
});
