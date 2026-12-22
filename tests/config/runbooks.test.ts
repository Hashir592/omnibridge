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

  it('[PLAT-1] the first-operator runbook has every command as the command itself takes it', () => {
    const runbook = readRepoFile('docs/ops/runbooks/first-operator.md');
    const run = 'docker compose -f infra/compose/compose.yaml --profile ops run --rm operator';
    for (const words of ['add --email', 'new-link --email', 'remove --email']) {
      expect(runbook).toContain(`${run} ${words}`);
    }
    expect(runbook).toContain('--reset-two-step');
    expect(runbook).toContain('PLATFORM_IP_ALLOWLIST');
    expect(runbook).toMatch(/leaves/i);
  });
});
