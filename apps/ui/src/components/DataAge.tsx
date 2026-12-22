import { StatusLabel } from '../kit/Badge.tsx';
import { formatDateTime } from '../lib/format.ts';
import { dataAge } from '../routes/health/rules.ts';

const DAY = 86_400_000;

/** Every channel read runs at least once a day, so older figures have missed one. */
export const isOld = (iso: string, now = Date.now()): boolean => now - Date.parse(iso) > DAY;

/** HLT-5: how old the figures are. More than a day old stands out, with an icon and ink text. */
export function DataAge({ at }: { at: string }) {
  const text = (
    <span className="num whitespace-nowrap" title={formatDateTime(at)}>
      {dataAge(at)}
    </span>
  );
  return isOld(at) ? (
    <StatusLabel tone="warning">{text}</StatusLabel>
  ) : (
    <span className="text-xs text-ink-muted">{text}</span>
  );
}
