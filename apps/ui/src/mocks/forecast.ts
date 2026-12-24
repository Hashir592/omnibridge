/**
 * The sales figures behind the forecast mock (forecastApi.ts), FC-1. Blended velocity is
 * 0.5 × v7 + 0.3 × v30 + 0.2 × v90. Bundle sales are already counted as component units, so
 * bundles are not listed. Synthetic data only.
 */
import { rng } from './random.ts';
import { uid } from './ids.ts';
import { skus } from './stock.ts';

const r = rng(4_9);
const round1 = (n: number) => Math.round(n * 10) / 10;

export const ROWS = skus
  .filter((s) => !s.bundle && s.active)
  .map((s) => {
    const base = 0.3 + r.next() * 6;
    const v7 = round1(base * (0.7 + r.next() * 0.7));
    const v30 = round1(base);
    const v90 = round1(base * (0.8 + r.next() * 0.4));
    return {
      id: uid(s.id),
      available: Math.max(0, s.available),
      v7,
      v30,
      v90,
      blended: round1(0.5 * v7 + 0.3 * v30 + 0.2 * v90),
    };
  });
