import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  api,
  csrfHeaders,
  reply,
  type AmazonFeedback,
  type EbayFeedback,
  type Paged,
} from '../../auth/api.ts';
import { useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog } from '../../kit/Dialog.tsx';
import { useToast } from '../../kit/Toast.tsx';

/** DEL-4. Apply the returned row to every cached page, even when the sheet closed during the call. */
export function ClearText<T extends AmazonFeedback | EbayFeedback>({
  feedback,
  onChanged,
}: {
  feedback: T;
  onChanged: (row: T) => void;
}) {
  const { session } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const ebay = 'can_reply' in feedback;
  const platform = ebay ? 'eBay' : 'Amazon';
  const { busy, error, run } = useWrite<T>(
    () => undefined,
    (r) => {
      if (!r?.ok)
        toast({
          tone: 'error',
          title: 'Check whether the feedback text was cleared',
          description: 'Open the feedback again and retry if its words are still there.',
        });
    },
  );
  if (!session?.user.isAdmin || feedback.comment_removed || !feedback.comment?.trim()) return null;

  const clear = async () => {
    const path = ebay
      ? '/customer-service/ebay/feedback/{feedbackId}/clear-text'
      : '/customer-service/amazon/feedback/{feedbackId}/clear-text';
    const r = await reply<T>(
      api.POST(path, {
        params: { path: { feedbackId: feedback.id } },
        headers: await csrfHeaders(),
      }),
    );
    if (r.ok) {
      const next = r.body as T;
      const filter = { queryKey: [ebay ? 'ebay-feedback' : 'amazon-feedback'] };
      await qc.cancelQueries(filter);
      qc.setQueriesData<Paged<T>>(
        filter,
        (old) => old && { ...old, items: old.items.map((f) => (f.id === next.id ? next : f)) },
      );
      if (!ebay) {
        // The five most recent comments can also be on an inactive account health page.
        qc.removeQueries({ queryKey: ['amazon-health'], type: 'inactive' });
        void qc.invalidateQueries({ queryKey: ['amazon-health'] });
      }
    }
    return r;
  };
  return (
    <div className="mb-4">
      <Button
        size="sm"
        variant="secondary"
        busy={busy}
        onClick={() => {
          setAsking(true);
        }}
      >
        Clear text
      </Button>
      {error && (
        <p className="mt-2 text-13 text-danger" role="alert">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        destructive
        title="Clear this feedback text?"
        description={
          <>
            This removes the buyer’s words{ebay ? ' and your reply' : ''} from OmniBridge for good.
            The rating stays. This cannot be undone. It does not change the feedback on {platform}.
          </>
        }
        confirmLabel="Clear text"
        onConfirm={() =>
          void run(clear, 'The server did not answer. It is safe to try again.', (r) => {
            if (r.status === 403) return 'Only an admin can clear feedback text.';
            if (!r.ok) return 'The text could not be cleared. Refresh the list and try again.';
            onChanged(r.body as T);
            return undefined;
          })
        }
      />
    </div>
  );
}
