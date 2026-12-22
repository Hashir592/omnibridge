import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import {
  amazonHealthApi,
  type AmazonThresholdSettings,
  type AmazonThresholds,
  type ApiProblem,
} from '../../auth/api.ts';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Input } from '../../kit/Field.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { InlineError } from '../catalogue/parts.tsx';
import {
  METRICS,
  draftOf,
  metricValue,
  readThresholds,
  type ThresholdErrors,
  type ThresholdSide,
} from './rules.ts';

const SIDES: ReadonlyArray<{ side: ThresholdSide; label: string }> = [
  { side: 'at_risk', label: 'At risk' },
  { side: 'critical', label: 'Critical' },
];

/** HLT-1: the workspace's thresholds, for admins. Amazon's only: eBay has its own page and rules. */
export function ThresholdsDialog({ onClose }: { onClose: () => void }) {
  const form = useId();
  const [busy, setBusy] = useState(false);
  const q = useQuery({
    queryKey: ['amazon-thresholds'],
    queryFn: amazonHealthApi.thresholds,
    // The form starts from what is stored now, never from an older copy.
    staleTime: 0,
    gcTime: 0,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lg"
      title="Amazon thresholds"
      description="Where each figure turns at risk and critical, for every Amazon account in this workspace."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={form} variant="primary" busy={busy} disabled={!q.data}>
            Save thresholds
          </Button>
        </>
      }
    >
      {q.isError ? (
        <ErrorState
          title="Thresholds could not load"
          body="The server did not answer. Try again."
          action={{ label: 'Try again', onClick: () => void q.refetch() }}
        />
      ) : q.data ? (
        <ThresholdsForm id={form} settings={q.data} onBusy={setBusy} onClose={onClose} />
      ) : (
        <LoadingRows rows={5} />
      )}
    </Dialog>
  );
}

export function ThresholdsForm({
  id,
  settings,
  onBusy,
  onClose,
}: {
  id: string;
  settings: AmazonThresholdSettings;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState(() => draftOf(settings.thresholds));
  const [errors, setErrors] = useState<ThresholdErrors>({});
  const [attempt, setAttempt] = useState(0);
  const { error, setError, run } = useWrite<AmazonThresholds>(onBusy);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (attempt > 0)
      form.current?.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
  }, [attempt]);

  const wrong = (e: ThresholdErrors) => {
    setErrors(e);
    setAttempt((n) => n + 1);
  };
  const save = () => {
    setError(undefined);
    const { value, errors: found } = readThresholds(draft);
    if (!value) {
      wrong(found);
      return;
    }
    setErrors({});
    void run(
      async () => {
        const r = await amazonHealthApi.setThresholds(value);
        // Here, not in the answer's handler: that is skipped once the dialog has been closed.
        if (r.ok) void qc.invalidateQueries({ queryKey: ['amazon-health'] });
        return r;
      },
      'The server did not answer, so the thresholds may not be saved. Try again.',
      (r) => {
        if (r.ok) {
          toast({ title: 'Thresholds saved', tone: 'success' });
          onClose();
          return undefined;
        }
        if (r.status === 403) return 'Only an admin can change the thresholds.';
        if (r.status === 400) {
          const named = ((r.body as ApiProblem | undefined)?.errors ?? []).filter((e) =>
            METRICS.some((m) => e.path.startsWith(`${m.key}.`)),
          );
          if (named.length > 0) {
            wrong(
              Object.fromEntries(named.map((e) => [e.path, 'The server refused this figure.'])),
            );
            return undefined;
          }
        }
        return 'The thresholds could not be saved. Try again.';
      },
    );
  };
  const grid = 'grid grid-cols-[minmax(0,1fr)_104px_104px] gap-x-4';

  return (
    <form
      id={id}
      ref={form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div aria-hidden className={cn(grid, 'pb-1.5 text-xs font-medium text-ink-muted')}>
        <span>Metric</span>
        {SIDES.map((s) => (
          <span key={s.side}>{s.label}</span>
        ))}
      </div>
      {METRICS.map(({ key, label, unit, below }) => {
        const d = settings.defaults[key];
        const found = SIDES.flatMap(({ side }) => errors[`${key}.${side}`] ?? []);
        return (
          <div key={key} className={cn(grid, 'items-center border-t border-divider py-2.5')}>
            <span className="min-w-0">
              <span className="block font-medium">{label}</span>
              <span className="num block text-xs text-ink-muted">
                {below ? 'Below' : 'From'} the figure. Default {metricValue(d.at_risk, unit)} and{' '}
                {metricValue(d.critical, unit)}
              </span>
            </span>
            {SIDES.map(({ side, label: sideLabel }) => {
              const bad = errors[`${key}.${side}`] !== undefined;
              return (
                <span key={side} className="relative">
                  <Input
                    aria-label={`${label}, ${sideLabel.toLowerCase()}${unit === 'percent' ? ', percent' : ''}`}
                    aria-invalid={bad}
                    aria-describedby={bad ? `${id}-${key}` : undefined}
                    inputMode="decimal"
                    autoComplete="off"
                    value={draft[key][side]}
                    onChange={(v) => {
                      setDraft((prev) => ({ ...prev, [key]: { ...prev[key], [side]: v } }));
                    }}
                    className={cn(
                      'num text-right',
                      unit === 'percent' && 'pr-7',
                      bad && 'border-danger',
                    )}
                  />
                  {unit === 'percent' && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-ink-muted"
                    >
                      %
                    </span>
                  )}
                </span>
              );
            })}
            {found.length > 0 && (
              <span
                id={`${id}-${key}`}
                className="col-span-3 pt-1.5 text-right text-xs font-medium text-danger"
              >
                {[...new Set(found)].join(' ')}
              </span>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider pt-3">
        <span className="text-xs text-ink-muted">
          The bands on the cards follow at once. A change here sends no alert by itself.
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setDraft(draftOf(settings.defaults));
            setErrors({});
          }}
        >
          Reset to defaults
        </Button>
      </div>
      {error !== undefined && (
        <div className="pt-3">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </form>
  );
}
