import { Field as BaseField } from '@base-ui/react/field';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Download } from 'lucide-react';
import { useState } from 'react';
import { platformApi, saveFile, type ApiProblem, type ApiReply } from '../../auth/api.ts';
import { Card, DetailRow } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { controlClass, Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDateTime, formatInt, londonDayKey } from '../../lib/format.ts';
import { CONSOLE, ConsoleFailure, Loading, refusal } from './parts.tsx';
import { confirmsTermination, TERMINATION_PHRASE, TERMINATION_POLL_MS } from './rules.ts';

const TERMINATION_KEY = [CONSOLE, 'ebay-termination'] as const;

/** The server's own words for a refused call, else the caller's fallback. */
function problemText(r: ApiReply<unknown>, fallback: string): string {
  const detail =
    r.status === 404 || r.status === 409
      ? (r.body as ApiProblem | undefined)?.detail || undefined
      : undefined;
  return refusal(r.status) ?? detail ?? fallback;
}

/** A plain inline error: icon and text, no tinted box (house rule). */
function InlineError({ children }: { children: string }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/**
 * EBAY-11, DEL-1 (6), DEL-3 (T-1503, ADR-097 2): the eBay termination. Started once, after typing
 * the phrase; then its progress against eBay's 10 days; once complete, its certificate. IDs, dates
 * and counts only (PLAT-3).
 */
export function EbayTerminationSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const state = useQuery({
    queryKey: TERMINATION_KEY,
    queryFn: platformApi.ebayTermination,
    refetchInterval: (q) =>
      q.state.data && q.state.data.completed_at === null ? TERMINATION_POLL_MS : false,
  });
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState('');
  // Kept apart: a start error belongs to the not-started and started views, a download error to
  // the completed one, so neither outlives the state it was about.
  const [startError, setStartError] = useState<string>();
  const [downloadError, setDownloadError] = useState<string>();

  const close = (open: boolean) => {
    setAsking(open);
    if (!open) setTyped('');
  };

  const start = useMutation({
    mutationFn: () => platformApi.startEbayTermination(TERMINATION_PHRASE),
    onSuccess: (r) => {
      close(false);
      if (r.ok) {
        setStartError(undefined);
        toast({
          title: 'eBay termination started',
          description: 'Every eBay account is being disconnected and its data deleted.',
          tone: 'info',
        });
        return;
      }
      setStartError(problemText(r, 'The eBay termination could not be started. Try again.'));
    },
    onError: () => {
      close(false);
      setStartError('The eBay termination could not be started. Try again.');
    },
    onSettled: () => qc.invalidateQueries({ queryKey: TERMINATION_KEY }),
  });

  const download = useMutation({
    mutationFn: platformApi.ebayTerminationCertificate,
    onSuccess: (r) => {
      if (r.ok) {
        setDownloadError(undefined);
        saveFile(r.body as Blob, `ebay-termination-certificate-${londonDayKey()}.txt`);
      } else
        setDownloadError(problemText(r, 'The certificate could not be downloaded. Try again.'));
    },
    onError: () => {
      setDownloadError('The certificate could not be downloaded. Try again.');
    },
  });

  const run = state.data;
  return (
    <Card title="eBay termination">
      {state.isError ? (
        <ConsoleFailure error={state.error} retry={() => void state.refetch()} />
      ) : state.isPending ? (
        <Loading />
      ) : (
        <div className="max-w-xl px-5 py-2">
          <p className="py-2 text-13 text-ink-muted">
            Use only if eBay has terminated OmniBridge’s developer keys. This disconnects every eBay
            account in every workspace and deletes its data, within eBay’s 10 days. Order, VAT and
            shipment records stay, with no buyer data. It cannot be undone.
          </p>
          {run && (
            <dl>
              <DetailRow label="Status">
                {run.completed_at ? (
                  <span className="font-medium">
                    Completed on {formatDateTime(run.completed_at)}
                  </span>
                ) : (
                  <span className="font-medium text-danger">Deleting</span>
                )}
              </DetailRow>
              <DetailRow label="Started">{formatDateTime(run.started_at)}</DetailRow>
              <DetailRow label="Deadline">{formatDateTime(run.deadline_at)}</DetailRow>
              <DetailRow label="Progress">
                <span className="num">
                  {formatInt(run.accounts_done)} of {formatInt(run.accounts_total)} accounts
                </span>
              </DetailRow>
              <DetailRow label="Records deleted">
                <span className="num">{formatInt(run.records_deleted)}</span>
              </DetailRow>
            </dl>
          )}
          {!run && (
            <div className="flex justify-end py-3">
              <Button
                variant="danger"
                disabled={start.isPending}
                onClick={() => {
                  setStartError(undefined);
                  setAsking(true);
                }}
              >
                Start eBay termination
              </Button>
            </div>
          )}
          {run?.completed_at && (
            <div className="flex justify-end py-3">
              <Button
                variant="secondary"
                disabled={download.isPending}
                onClick={() => {
                  download.mutate();
                }}
              >
                <Download className="size-4" aria-hidden />
                {download.isPending ? 'Downloading…' : 'Download certificate'}
              </Button>
            </div>
          )}
          {run?.completed_at
            ? downloadError && (
                <div className="py-2">
                  <InlineError>{downloadError}</InlineError>
                </div>
              )
            : startError && (
                <div className="py-2">
                  <InlineError>{startError}</InlineError>
                </div>
              )}
        </div>
      )}
      <Dialog
        open={asking}
        onOpenChange={close}
        size="sm"
        title="Start the eBay termination?"
        description="Every eBay account in every workspace is disconnected and its data deleted. Order, VAT and shipment records stay, with no buyer data. It cannot be undone or stopped."
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                close(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              form="ebay-termination-confirm"
              type="submit"
              disabled={!confirmsTermination(typed) || start.isPending}
            >
              {start.isPending ? 'Starting…' : 'Terminate eBay data'}
            </Button>
          </>
        }
      >
        <form
          id="ebay-termination-confirm"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (confirmsTermination(typed) && !start.isPending) start.mutate();
          }}
        >
          <Field label={`Type ${TERMINATION_PHRASE} to confirm`}>
            <BaseField.Control
              value={typed}
              onValueChange={(v) => {
                setTyped(v);
              }}
              autoComplete="off"
              spellCheck={false}
              className={cn(controlClass, 'font-mono')}
            />
          </Field>
        </form>
      </Dialog>
    </Card>
  );
}
