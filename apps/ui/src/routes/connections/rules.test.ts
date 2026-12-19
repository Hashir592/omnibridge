import { expect, it } from 'vitest';
import { summary } from './rules.ts';

it('[INT-4] the line says every connection works only when every one does', () => {
  expect(summary(['active', 'active'])).toBe('Every connection is working');
  expect(summary(['active', 'disconnected'])).toBe('1 not connected');
  expect(summary(['error', 'needs_reauth', 'paused', 'active'])).toBe('2 need attention, 1 paused');
  expect(summary([])).toBe('Nothing is connected yet');
});
