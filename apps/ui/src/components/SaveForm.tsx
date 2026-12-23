import { CircleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ApiReply } from '../auth/api.ts';
import { Card } from './Card.tsx';

/** A form in a card: its fields, one refusal line, and the buttons in a foot of their own. */
export function SaveForm({
  title,
  error,
  footer,
  onSubmit,
  invalid,
  children,
}: {
  title: string;
  error: string | undefined;
  footer: ReactNode;
  onSubmit: () => void;
  /** Changes each time a submit found something wrong: the first wrong field gets the focus. */
  invalid: number;
  children: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (invalid > 0)
      form.current?.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
  }, [invalid]);
  return (
    <Card title={title}>
      <form
        ref={form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="px-5 py-5">{children}</div>
        {error !== undefined && (
          <p role="alert" className="flex items-start gap-2 px-5 pb-4 text-13 text-danger">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{error}</span>
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 rounded-b-card border-t border-divider bg-rail px-5 py-3">
          {footer}
        </div>
      </form>
    </Card>
  );
}

/**
 * Runs one write at a time. `lost` is for no answer at all: it may or may not have been saved.
 * `done` is not called once the form has gone (browser Back, another tab): an answer that comes
 * late must not pull someone back in. `late` gets that answer instead, for a write whose failure
 * the person still has to hear about.
 */
export function useWrite<T>(
  onSaving: (busy: boolean) => void,
  late?: (r: ApiReply<T> | undefined) => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const running = useRef(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const run = async (
    call: () => Promise<ApiReply<T>>,
    lost: string,
    done: (r: ApiReply<T>) => string | undefined,
  ) => {
    // A second submit before the button is disabled would create a second record.
    if (running.current) return;
    running.current = true;
    setBusy(true);
    onSaving(true);
    setError(undefined);
    let r: ApiReply<T> | undefined;
    try {
      r = await call();
    } catch {
      r = undefined;
    }
    running.current = false;
    onSaving(false);
    if (!here.current) {
      late?.(r);
      return;
    }
    setBusy(false);
    setError(r === undefined ? lost : done(r));
  };
  return { busy, error, setError, run };
}
