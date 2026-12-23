import { Clock, OctagonAlert } from 'lucide-react';
import { cn } from '../../lib/cn.ts';
import { formatDateTime } from '../../lib/format.ts';
import { replyTimer } from './amazon-rules.ts';

/** The 24-hour timer: an icon and words, so the colour is never the only sign. */
export function ReplyTimer({ dueAt, now }: { dueAt: string; now: number }) {
  const { text, tone } = replyTimer(dueAt, now);
  const Icon = tone === 'danger' ? OctagonAlert : Clock;
  return (
    <span
      className={cn(
        'num inline-flex shrink-0 items-center gap-1 text-xs whitespace-nowrap',
        tone === 'neutral' ? 'text-ink-muted' : 'font-medium text-ink',
      )}
      title={`Amazon expects a reply by ${formatDateTime(dueAt)}`}
    >
      <Icon
        className={cn(
          'size-3.5',
          tone === 'danger' && 'text-danger',
          tone === 'warning' && 'text-warning',
        )}
        aria-hidden
      />
      {text}
    </span>
  );
}
