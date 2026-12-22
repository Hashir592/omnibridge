import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { ebayServiceApi, type ReplyTemplate } from '../../auth/api.ts';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { Button, IconButton } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input, TextArea } from '../../kit/Field.tsx';
import { ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { InlineError } from '../catalogue/parts.tsx';
import { MESSAGE_MAX, TEMPLATES_MAX, TEMPLATE_NAME_MAX, textError } from './ebay-rules.ts';

/** CS-1: the saved replies of the workspace. Admins only; the whole list is saved at once. */
export function TemplatesDialog({ onClose }: { onClose: () => void }) {
  const { persona } = useAppState();
  const id = useId();
  const [busy, setBusy] = useState(false);
  // Read afresh each time it opens, and not again while someone types: the whole list is saved, so
  // starting from an old copy would delete what another admin added meanwhile.
  const q = useQuery({
    queryKey: ['reply-templates-edit', persona],
    queryFn: () => ebayServiceApi.templates(),
    gcTime: 0,
    staleTime: Infinity,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="lg"
      title="Saved replies"
      description="For everyone in this workspace. They hold no names, addresses or order details: those belong in the message itself."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={id} variant="primary" busy={busy} disabled={!q.data}>
            Save replies
          </Button>
        </>
      }
    >
      {q.data ? (
        <TemplatesForm id={id} saved={q.data} onSaving={setBusy} onDone={onClose} />
      ) : q.isError ? (
        <ErrorState
          title="Saved replies could not load"
          body="Try again; if it keeps failing, check Status."
          action={{ label: 'Try again', onClick: () => void q.refetch() }}
        />
      ) : (
        <LoadingRows rows={3} />
      )}
    </Dialog>
  );
}

type Errors = Record<string, { name?: string | undefined; text?: string | undefined }>;

export function TemplatesForm({
  id,
  saved,
  onSaving,
  onDone,
}: {
  id: string;
  saved: ReplyTemplate[];
  onSaving: (busy: boolean) => void;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  // A copy: an answer that arrives while someone types must not replace what they typed.
  const [rows, setRows] = useState(saved);
  const [errors, setErrors] = useState<Errors>({});
  const form = useRef<HTMLFormElement>(null);
  const { error, run } = useWrite<{ templates: ReplyTemplate[] }>(onSaving);

  const change = (rowId: string, part: Partial<ReplyTemplate>) => {
    setRows((all) => all.map((r) => (r.id === rowId ? { ...r, ...part } : r)));
    setErrors((e) => ({ ...e, [rowId]: {} }));
  };
  const move = (i: number, by: -1 | 1) => {
    setRows((all) => {
      const next = [...all];
      const [row] = next.splice(i, 1);
      if (row) next.splice(i + by, 0, row);
      return next;
    });
  };
  const save = () => {
    const wrong: Errors = {};
    for (const r of rows) {
      const name = textError(r.name, TEMPLATE_NAME_MAX, 'Give it a short name.');
      const text = textError(r.text, MESSAGE_MAX, 'Write the reply.');
      if (name !== undefined || text !== undefined) wrong[r.id] = { name, text };
    }
    setErrors(wrong);
    if (Object.keys(wrong).length > 0) {
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    void run(
      () =>
        ebayServiceApi.setTemplates(
          rows.map((r) => ({ id: r.id, name: r.name.trim(), text: r.text.trim() })),
        ),
      'The server did not answer, so the change may not be saved. Try again.',
      (r) => {
        if (!r.ok)
          return r.status === 403
            ? 'Only an admin can change saved replies.'
            : 'The change could not be saved. Try again.';
        const { templates } = r.body as { templates: ReplyTemplate[] };
        qc.setQueriesData({ queryKey: ['reply-templates'] }, templates);
        toast({ title: 'Saved replies updated', tone: 'success' });
        onDone();
        return undefined;
      },
    );
  };

  return (
    <form
      ref={form}
      id={id}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {rows.length === 0 && (
        <p className="pb-3 text-13 text-ink-muted">
          No saved replies yet. Add the answers you write most, such as “Dispatched today”.
        </p>
      )}
      <ul aria-label="Saved replies" className="flex flex-col gap-3">
        {rows.map((r, i) => (
          <li key={r.id} className="rounded-card border border-border px-4 pt-3 pb-4">
            <div className="flex items-end gap-1">
              <Field label="Name" error={errors[r.id]?.name} className="flex-1">
                <Input
                  value={r.name}
                  onChange={(name) => {
                    change(r.id, { name });
                  }}
                />
              </Field>
              <span className="ml-2 flex self-start pt-6">
                <IconButton
                  label={`Move ${r.name || 'this reply'} up`}
                  icon={<ArrowUp />}
                  disabled={i === 0}
                  onClick={() => {
                    move(i, -1);
                  }}
                />
                <IconButton
                  label={`Move ${r.name || 'this reply'} down`}
                  icon={<ArrowDown />}
                  disabled={i === rows.length - 1}
                  onClick={() => {
                    move(i, 1);
                  }}
                />
                <IconButton
                  label={`Remove ${r.name || 'this reply'}`}
                  icon={<Trash2 />}
                  onClick={() => {
                    setRows((all) => all.filter((x) => x.id !== r.id));
                  }}
                />
              </span>
            </div>
            <Field label="Reply" error={errors[r.id]?.text} className="mt-3">
              <TextArea
                value={r.text}
                rows={3}
                onChange={(text) => {
                  change(r.id, { text });
                }}
              />
            </Field>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex items-center gap-3">
        <Button
          size="sm"
          icon={<Plus />}
          disabled={rows.length >= TEMPLATES_MAX}
          onClick={() => {
            setRows((all) => [...all, { id: crypto.randomUUID(), name: '', text: '' }]);
          }}
        >
          Add a reply
        </Button>
        {rows.length >= TEMPLATES_MAX && (
          <span className="text-xs text-ink-muted">At most {TEMPLATES_MAX} saved replies.</span>
        )}
      </div>
      {error !== undefined && (
        <div className="pt-3">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </form>
  );
}
