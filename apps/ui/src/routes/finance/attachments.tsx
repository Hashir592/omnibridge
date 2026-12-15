/**
 * Invoice files on an expense (EXP-6): PDF, JPG or PNG up to 10 MB. Every file is virus-scanned
 * before anyone can open it, so only a clean one has a download link.
 */
import { FileUp, LoaderCircle, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import {
  financeApi,
  type ApiReply,
  type ExpenseAttachment,
  type ExpenseDetail,
} from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button, IconButton } from '../../kit/Button.tsx';
import { ConfirmDialog } from '../../kit/Dialog.tsx';
import { formatDateTime } from '../../lib/format.ts';
import { InlineError } from './parts.tsx';
import { fileProblem, formatBytes, refusalText } from './rules.ts';

function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = typeof r.result === 'string' ? r.result : '';
      resolve(url.slice(url.indexOf(',') + 1));
    };
    r.onerror = () => {
      reject(new Error('unreadable file'));
    };
    r.readAsDataURL(file);
  });
}

/** Uploads one file after another; answers the problems in plain words, empty when all went. */
export async function uploadFiles(expenseId: string, files: readonly File[]): Promise<string[]> {
  const problems: string[] = [];
  for (const file of files) {
    const bad = fileProblem(file);
    if (bad) {
      problems.push(bad);
      continue;
    }
    try {
      const r: ApiReply<ExpenseAttachment> = await financeApi.attach(
        expenseId,
        file.name,
        await base64Of(file),
      );
      if (!r.ok) problems.push(`${file.name}: ${refusalText(r, 'it could not be uploaded.')}`);
    } catch {
      problems.push(`${file.name}: it could not be uploaded.`);
    }
  }
  return problems;
}

/** The "Choose files" control; the input itself is visually hidden but focusable. */
export function FilePicker({
  label,
  onPick,
  disabled = false,
}: {
  label: string;
  onPick: (files: File[]) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="inline-flex h-9 w-fit cursor-pointer items-center gap-2 rounded-ctl border border-border bg-card px-3 text-13 font-medium shadow-card hover:bg-hover focus-within:outline-2 focus-within:outline-brand-600 has-disabled:cursor-default has-disabled:opacity-50"
    >
      <FileUp className="size-4" aria-hidden />
      {label}
      <input
        id={id}
        type="file"
        multiple
        disabled={disabled}
        accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
        className="sr-only"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length > 0) onPick(files);
        }}
      />
    </label>
  );
}

function State({ state }: { state: ExpenseAttachment['state'] }) {
  if (state === 'clean') return null;
  if (state === 'scanning')
    return (
      <span className="inline-flex items-center gap-1.5 text-13 text-ink-muted">
        <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden /> Checking for
        viruses
      </span>
    );
  return (
    <StatusLabel tone={state === 'infected' ? 'danger' : 'warning'}>
      {state === 'infected' ? 'Virus found, blocked' : 'Could not be checked'}
    </StatusLabel>
  );
}

/** Opens the 5-minute link. Only http(s) is followed, and the opener is not handed over. */
export function openLink(url: string): boolean {
  let target: URL;
  try {
    target = new URL(url, window.location.href);
  } catch {
    return false;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return false;
  const a = document.createElement('a');
  a.href = target.href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.click();
  return true;
}

export function AttachmentsCard({
  expense,
  onChanged,
}: {
  expense: ExpenseDetail;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [removing, setRemoving] = useState<ExpenseAttachment | null>(null);

  const add = async (files: File[]) => {
    setBusy(true);
    setProblems(await uploadFiles(expense.id, files));
    setBusy(false);
    onChanged();
  };
  const open = async (a: ExpenseAttachment) => {
    setProblems([]);
    try {
      const r = await financeApi.attachmentLink(expense.id, a.id);
      if (r.ok && openLink((r.body as { url: string }).url)) return;
      setProblems([`${a.filename}: ${refusalText(r, 'it could not be opened. Try again.')}`]);
    } catch {
      setProblems(['The server did not answer. Try again.']);
    }
  };
  const remove = async (a: ExpenseAttachment) => {
    setProblems([]);
    try {
      const r = await financeApi.deleteAttachment(expense.id, a.id);
      if (!r.ok) setProblems([refusalText(r, 'The file could not be removed. Try again.')]);
    } catch {
      setProblems(['The server did not answer. Try again.']);
    }
    onChanged();
  };

  return (
    <Card title={`Attachments (${String(expense.attachments.length)})`}>
      {expense.attachments.length > 0 && (
        <ul aria-label="Attachments" className="px-5 py-1.5">
          {expense.attachments.map((a) => (
            <li
              key={a.id}
              className="flex items-center gap-3 border-b border-divider py-2.5 last:border-0"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-13 font-medium">{a.filename}</span>
                <span className="num block text-xs text-ink-muted">
                  {formatBytes(a.size_bytes)} · added {formatDateTime(a.uploaded_at)}
                </span>
              </span>
              {a.state === 'clean' ? (
                <Button
                  size="sm"
                  aria-label={`Download ${a.filename}`}
                  onClick={() => void open(a)}
                >
                  Download
                </Button>
              ) : (
                <State state={a.state} />
              )}
              <IconButton
                label={`Remove ${a.filename}`}
                icon={<Trash2 />}
                onClick={() => {
                  setRemoving(a);
                }}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-col gap-3 border-t border-divider px-5 py-4 first:border-t-0">
        <div className="flex flex-wrap items-center gap-3">
          <FilePicker
            label={busy ? 'Uploading…' : 'Add files'}
            disabled={busy}
            onPick={(f) => void add(f)}
          />
          <span className="text-xs text-ink-muted">PDF, JPG or PNG, up to 10 MB each.</span>
        </div>
        {problems.map((p) => (
          <InlineError key={p}>{p}</InlineError>
        ))}
      </div>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => {
          if (!o) setRemoving(null);
        }}
        title="Remove this file?"
        description={`${removing?.filename ?? 'The file'} is deleted for good. The expense stays.`}
        confirmLabel="Remove file"
        destructive
        onConfirm={() => {
          if (removing) void remove(removing);
        }}
      />
    </Card>
  );
}
