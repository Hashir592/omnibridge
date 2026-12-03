import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useRouterState } from '@tanstack/react-router';
import { CircleCheck, Clock, OctagonAlert, Printer, Undo2, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { saveFile, shippingApi, type LabelBatch, type LabelBatchItem } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { formatInt } from '../../lib/format.ts';
import { TRACKING_SENT, itemText } from './rules.ts';

/** The Shipping tab's own pages. Rules and settings are read by everyone, changed by admins. */
export function ShippingNav() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const links = [
    { to: '/shipping', label: 'Desk' },
    { to: '/shipping/reconcile', label: 'Reconcile' },
    { to: '/shipping/rules', label: 'Rules' },
    { to: '/shipping/settings', label: 'Settings' },
  ] as const;
  return (
    <nav aria-label="Shipping" className="flex gap-1 border-b border-divider">
      {links.map((l) => {
        const on = path === l.to;
        return (
          <Link
            key={l.to}
            to={l.to}
            aria-current={on ? 'page' : undefined}
            className={cn(
              '-mb-px border-b-2 px-3 py-2 text-13 font-medium',
              on ? 'border-side text-ink' : 'border-transparent text-ink-muted hover:text-ink',
            )}
          >
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function Panel({
  title,
  aside,
  children,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-card border border-border bg-card shadow-card">
      <header className="flex items-center gap-3 border-b border-divider px-5 py-3.5">
        <h2 className="min-w-0 text-sm font-semibold">{title}</h2>
        {aside && <div className="ml-auto shrink-0">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

/** Carrier accounts and settings, shared by every shipping screen. */
export function useShippingBasics() {
  const { session, persona } = useAppState();
  const carriers = useQuery({
    queryKey: ['shipping', 'carriers', persona],
    queryFn: shippingApi.carriers,
    enabled: !!session,
  });
  const settings = useQuery({
    queryKey: ['shipping', 'settings', persona],
    queryFn: shippingApi.settings,
    enabled: !!session,
  });
  return { carriers, settings };
}

/** Polls a label batch until every item is settled (SHP-2). */
export function useBatch(start: LabelBatch | null) {
  return useQuery({
    queryKey: ['shipping', 'batch', start?.id],
    queryFn: () => shippingApi.batch(start?.id ?? ''),
    enabled: !!start,
    initialData: start ?? undefined,
    refetchInterval: (q) => (q.state.data?.done || q.state.status === 'error' ? false : 800),
    retry: 2,
  });
}

/** Downloads a streamed PDF at once; nothing is kept in the browser. */
export async function download(
  call: Promise<{ ok: boolean; status: number; body: unknown }>,
  name: string,
  onError: (status: number) => void,
): Promise<boolean> {
  const r = await call;
  if (r.ok && r.body instanceof Blob) {
    saveFile(r.body, name);
    return true;
  }
  onError(r.status);
  return false;
}

const TONE: Record<LabelBatchItem['state'], { icon: LucideIcon; tone: string }> = {
  queued: { icon: Clock, tone: 'text-ink-muted' },
  creating: { icon: Clock, tone: 'text-ink-muted' },
  created: { icon: CircleCheck, tone: 'text-success' },
  failed: { icon: OctagonAlert, tone: 'text-danger' },
  refused: { icon: OctagonAlert, tone: 'text-warning' },
};

/**
 * A label batch as it settles (SHP-2): each order's state, the carrier's own message and code
 * (SHIP-4), print all labels as one PDF, packing slips when the setting is on, reprint and void.
 */
export function Results({
  start,
  packingSlips,
  onDone,
}: {
  start: LabelBatch;
  packingSlips: boolean;
  onDone: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const batch = useBatch(start);
  const items = batch.data?.items ?? start.items;
  const done = batch.data?.done ?? false;
  // If the batch cannot be read, say so and let the packer close the panel.
  const lost = batch.isError && !done;
  const created = items.filter((i) => i.state === 'created' && i.shipment_id);
  const problems = items.filter((i) => i.state === 'failed' || i.state === 'refused');
  const [voided, setVoided] = useState<Set<string>>(new Set());
  const [voiding, setVoiding] = useState<LabelBatchItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const printable = created.filter((i) => !voided.has(i.shipment_id ?? ''));
  // Ship together puts several orders on one label: count and print each label once.
  const labels = [...new Set(printable.map((i) => i.shipment_id ?? ''))];
  const madeLabels = new Set(created.map((i) => i.shipment_id)).size;

  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: ['shipping', 'desk'] });
  }, [done, qc]);

  const fail = (what: string) => () => {
    toast({ title: `${what} could not be downloaded. Try again.`, tone: 'error' });
  };

  const printAll = async () => {
    setBusy('print');
    await download(shippingApi.printLabels(labels), 'labels.pdf', fail('The labels'));
    setBusy(null);
  };
  const slips = async () => {
    setBusy('slips');
    await download(
      shippingApi.packingSlips(printable.map((i) => i.order_id)),
      'packing-slips.pdf',
      fail('The packing slips'),
    );
    setBusy(null);
  };
  const reprint = async (i: LabelBatchItem) => {
    setBusy(i.order_id);
    const r = await shippingApi.reprint(i.shipment_id ?? '');
    setBusy(null);
    if (r.status === 202) {
      toast({
        title: 'The label is being fetched again',
        description: 'Try Reprint again in a minute. No new label is bought.',
      });
      return;
    }
    if (r.ok && r.body instanceof Blob) saveFile(r.body, `label-${i.order_ref}.pdf`);
    else fail('The label')();
  };

  return (
    <Panel
      title={
        !done
          ? `Creating ${formatInt(items.length)} label${items.length === 1 ? '' : 's'}…`
          : madeLabels === 0
            ? 'No labels created'
            : `${formatInt(madeLabels)} label${madeLabels === 1 ? '' : 's'} created${
                madeLabels < created.length ? ` for ${formatInt(created.length)} orders` : ''
              }`
      }
    >
      <div role="status" aria-live="polite" className="px-5 pt-3">
        {lost && (
          <p className="mb-2 flex items-start gap-2 text-13">
            <OctagonAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
            <span>
              The result could not be read. Labels may still be created: check the desk and the
              order pages before trying again.
            </span>
          </p>
        )}
        {done && problems.length > 0 && (
          <p className="mb-2 flex items-start gap-2 text-13">
            <OctagonAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
            <span>
              <span className="font-semibold text-danger">
                {formatInt(problems.length)} not created.{' '}
              </span>
              They stay on the desk; nothing was bought for them.
            </span>
          </p>
        )}
        <ul aria-label="Label results" className="max-h-[360px] overflow-y-auto">
          {[...problems, ...items.filter((i) => !problems.includes(i))].map((i) => {
            const t = TONE[i.state];
            const Icon = t.icon;
            const isVoided = voided.has(i.shipment_id ?? '');
            return (
              <li
                key={i.order_id}
                className="flex items-start gap-2.5 border-b border-divider py-2.5 text-13 last:border-0"
              >
                <Icon className={cn('mt-0.5 size-4 shrink-0', t.tone)} aria-hidden />
                <span className="min-w-0 flex-1">
                  <Link
                    to="/orders/$orderId"
                    params={{ orderId: i.order_id }}
                    className="ref font-medium hover:underline"
                  >
                    {i.order_ref}
                  </Link>
                  <span
                    className={cn('block text-xs text-ink-muted', i.state === 'created' && 'ref')}
                  >
                    {isVoided ? 'Label voided; back on the desk' : itemText(i)}
                  </span>
                </span>
                {i.state === 'created' && i.shipment_id && !isVoided && (
                  <span className="flex shrink-0 gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy === i.order_id}
                      onClick={() => void reprint(i)}
                    >
                      Reprint
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setVoiding(i);
                      }}
                    >
                      Void
                    </Button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="flex flex-col gap-2 border-t border-divider px-5 py-4">
        {printable.length > 0 && (
          <Button
            variant="primary"
            icon={<Printer />}
            disabled={busy === 'print'}
            onClick={() => void printAll()}
          >
            Print labels (1 PDF, {formatInt(labels.length)} label
            {labels.length === 1 ? '' : 's'})
          </Button>
        )}
        <div className={cn('grid gap-2', packingSlips && printable.length > 0 && 'grid-cols-2')}>
          {packingSlips && printable.length > 0 && (
            <Button disabled={busy === 'slips'} onClick={() => void slips()}>
              Packing slips
            </Button>
          )}
          <Button disabled={!done && !lost} onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
      {voiding?.shipment_id && (
        <VoidDialog
          shipmentId={voiding.shipment_id}
          orderRef={voiding.order_ref}
          onClose={(didVoid) => {
            if (didVoid) setVoided((s) => new Set([...s, voiding.shipment_id ?? '']));
            setVoiding(null);
          }}
        />
      )}
    </Panel>
  );
}

/**
 * SHP-5: void a label. Every order on it goes back to Awaiting dispatch and the label joins the
 * reconcile list. Evri has no void, so the label must be checked with Evri by hand. Refused in
 * plain words once tracking went to the channel (ADR-089).
 */
export function VoidDialog({
  shipmentId,
  orderRef,
  onClose,
}: {
  shipmentId: string;
  orderRef: string;
  onClose: (voided: boolean) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    const r = await shippingApi.void(shipmentId);
    setBusy(false);
    if (r.ok) {
      void qc.invalidateQueries();
      toast({
        title: `Label for ${orderRef} voided`,
        description: 'The order is back on the desk. The label is on the reconcile list.',
        tone: 'success',
      });
      onClose(true);
      return;
    }
    const code = (r.body as { code?: string } | undefined)?.code;
    setError(
      r.status === 409 && code === 'tracking_sent'
        ? TRACKING_SENT
        : 'The label could not be voided. Try again.',
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose(false);
      }}
      title={`Void the label for ${orderRef}?`}
      description="Every order on this label goes back to Awaiting dispatch."
      footer={
        <>
          <Button
            onClick={() => {
              onClose(false);
            }}
          >
            Keep label
          </Button>
          <Button variant="danger" icon={<Undo2 />} disabled={busy} onClick={() => void go()}>
            Void label
          </Button>
        </>
      }
    >
      <p className="text-13 text-ink-muted">
        Evri has no way to cancel a label, so the label goes on the reconcile list. Check it with
        Evri by hand, then mark it checked there.
      </p>
      {error && (
        <p role="alert" className="mt-3 flex items-start gap-1.5 text-13 text-danger">
          <OctagonAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {error}
        </p>
      )}
    </Dialog>
  );
}
