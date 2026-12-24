import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ordersApi, type ApiProblem } from '../auth/api.ts';
import { Button } from '../kit/Button.tsx';
import { ConfirmDialog } from '../kit/Dialog.tsx';
import { useToast } from '../kit/Toast.tsx';
import { useWrite } from './SaveForm.tsx';

/**
 * "Return to stock" on a refund (INV-3, ADR-114 8). It asks first and works once. When the server
 * refuses, its sentence says why (not dispatched, no goods in the refund, no Master SKU).
 */
export function ReturnToStock({
  orderId,
  refundId,
  orderRef,
}: {
  orderId: string;
  refundId: string;
  orderRef: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { run } = useWrite<unknown>(setBusy);
  const save = async () => {
    const lost = 'The server did not answer. Look again before you try again.';
    const outcome: { failed: string | undefined } = { failed: lost };
    await run(
      () => ordersApi.returnToStock(orderId, refundId),
      lost,
      (r) => {
        outcome.failed = r.ok
          ? undefined
          : ((r.status === 409 ? (r.body as ApiProblem | undefined)?.detail : undefined) ??
            'It could not be saved. Try again.');
        return undefined;
      },
    );
    if (outcome.failed === undefined) {
      toast({ title: 'Back in stock', description: `Order ${orderRef}`, tone: 'success' });
    } else {
      toast({ title: 'Not put back in stock', description: outcome.failed, tone: 'error' });
    }
    // Whatever the answer was, show what the server holds now.
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['returns'] }),
      qc.invalidateQueries({ queryKey: ['order', orderId] }),
    ]);
  };
  return (
    <>
      <Button
        size="sm"
        busy={busy}
        aria-label={`Return to stock, order ${orderRef}`}
        onClick={() => {
          setAsking(true);
        }}
      >
        Return
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Return these goods to stock?"
        description="Do this once the goods are back on your shelf. Stock goes up by the refunded quantity and your channels are updated. To undo it, make a stock adjustment."
        confirmLabel="Return to stock"
        onConfirm={() => void save()}
      />
    </>
  );
}
