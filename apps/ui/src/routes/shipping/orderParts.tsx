import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MapPinOff, Printer } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { saveFile, shippingApi, type OrderShipment, type TrackingPush } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { PROVIDER_LABEL } from '../../lib/connections.ts';
import { formatDateTime } from '../../lib/format.ts';
import { VoidDialog, download } from './parts.tsx';

/*
 * The shipping pieces of the order page (T-0320): tracking pushes per channel (TRK-3), the check
 * of an address that changed after the label, and the packing slip when the setting is on.
 * Each shows only for users with the Shipping tab, because its routes are Shipping routes.
 */

const LABEL_STATE: Record<OrderShipment['status'], { text: string; tone: string }> = {
  requested: { text: 'Being bought', tone: 'bg-[#e2e5ea] text-ink-muted' },
  // Dark ink on the green fill: success green on success-bg is under 4.5:1 at this size.
  created: { text: 'Created', tone: 'bg-success-bg text-ink' },
  failed: { text: 'Failed', tone: 'bg-danger-bg text-danger' },
  voided: { text: 'Voided', tone: 'bg-[#e2e5ea] text-ink-muted' },
};

/**
 * SHP-5 (ADR-096 1): every label on the order, newest first, voided ones included. Reprint and
 * Void are offered on created labels only, and only to users with the Shipping tab.
 */
export function OrderLabels({
  orderRef,
  shipments,
}: {
  orderRef: string;
  shipments: OrderShipment[];
}) {
  const { session, persona } = useAppState();
  const toast = useToast();
  const shipping = !!session?.tabs.includes('shipping');
  const [busy, setBusy] = useState<string | null>(null);
  const [voiding, setVoiding] = useState<OrderShipment | null>(null);
  // The service's own name when the carriers can be read (Shipping tab), else its code.
  const carriers = useQuery({
    queryKey: ['shipping', 'carriers', persona],
    queryFn: shippingApi.carriers,
    enabled: shipping && shipments.length > 0,
  });
  const service = (s: OrderShipment) =>
    carriers.data
      ?.find((c) => c.provider === s.provider)
      ?.services.find((x) => x.code === s.service_code)?.name;
  if (shipments.length === 0) return null;
  const reprint = async (s: OrderShipment) => {
    setBusy(s.id);
    const r = await shippingApi.reprint(s.id);
    setBusy(null);
    if (r.status === 202) {
      toast({
        title: 'The label is being fetched again',
        description: 'Try Reprint again in a minute. No new label is bought.',
      });
      return;
    }
    if (r.ok && r.body instanceof Blob) saveFile(r.body, `label-${orderRef}.pdf`);
    else toast({ title: 'The label could not be fetched. Try again.', tone: 'error' });
  };
  return (
    <>
      <ul aria-label="Labels on this order" className="border-t border-divider px-5 py-3">
        {shipments.map((s) => (
          <li key={s.id} className="py-2 text-13">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                {service(s) ?? (
                  <>
                    {PROVIDER_LABEL[s.provider]}{' '}
                    <span className="ref text-ink-muted">{s.service_code}</span>
                  </>
                )}
              </span>
              <span
                className={cn(
                  'shrink-0 rounded-full px-2 text-xs leading-5 font-medium',
                  LABEL_STATE[s.status].tone,
                )}
              >
                {LABEL_STATE[s.status].text}
              </span>
            </div>
            <div className="mt-0.5">
              <span className="num text-xs text-ink-muted">
                {s.tracking_number ? (
                  <span className="ref">{s.tracking_number}</span>
                ) : (
                  'No tracking yet'
                )}
                {', '}
                {formatDateTime(s.created_at)}
              </span>
              {shipping && s.status === 'created' && (
                <span className="mt-2 flex gap-2">
                  <Button size="sm" disabled={busy === s.id} onClick={() => void reprint(s)}>
                    Reprint
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      setVoiding(s);
                    }}
                  >
                    Void
                  </Button>
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
      {voiding && (
        <VoidDialog
          shipmentId={voiding.id}
          orderRef={orderRef}
          onClose={() => {
            setVoiding(null);
          }}
        />
      )}
    </>
  );
}

const STATE: Record<TrackingPush['state'], { text: string; tone: string }> = {
  pending: { text: 'Pending', tone: 'text-ink-muted' },
  sent: { text: 'Sent', tone: 'text-ink' },
  confirmed: { text: 'Confirmed', tone: 'text-success' },
  failed: { text: 'Failed', tone: 'font-medium text-danger' },
};

/** TRK-3: each tracking push in plain words, with the last error; admins can resend a failed one. */
export function TrackingPushes({ orderId }: { orderId: string }) {
  const { session, persona } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const shipping = !!session?.tabs.includes('shipping');
  const admin = !!session?.user.isAdmin;
  const [busy, setBusy] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['order', orderId, 'tracking', persona],
    queryFn: () => shippingApi.tracking(orderId),
    enabled: shipping,
    retry: false,
  });
  if (!shipping || !q.data || q.data.length === 0) return null;
  const resend = async (p: TrackingPush) => {
    setBusy(p.id);
    const r = await shippingApi.resendTracking(p.id);
    setBusy(null);
    if (!r.ok) {
      toast({ title: 'Tracking could not be queued again. Try again.', tone: 'error' });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['order', orderId] });
    toast({ title: 'Tracking queued to send again', tone: 'success' });
  };
  return (
    <ul aria-label="Tracking sent to the channel" className="border-t border-divider px-5 py-3">
      {q.data.map((p) => (
        <li key={p.id} className="py-1.5 text-13">
          <div className="flex items-baseline justify-between gap-3">
            <span className="ref">{p.tracking_number}</span>
            <span className={STATE[p.state].tone}>{STATE[p.state].text}</span>
          </div>
          <p className="num mt-0.5 text-xs text-ink-muted">
            {p.state === 'confirmed' && p.confirmed_at
              ? `Confirmed by the channel ${formatDateTime(p.confirmed_at)}`
              : p.state === 'failed'
                ? `${String(p.attempts)} attempt${p.attempts === 1 ? '' : 's'}${
                    p.last_error
                      ? `; last error ${p.last_error.code} at ${formatDateTime(p.last_error.at)}`
                      : ''
                  }${p.next_attempt_at ? `; next try ${formatDateTime(p.next_attempt_at)}` : ''}`
                : p.state === 'pending'
                  ? p.next_attempt_at
                    ? `Sends ${formatDateTime(p.next_attempt_at)}`
                    : 'Waiting to send'
                  : 'Sent; waiting for the channel to confirm'}
          </p>
          {admin && p.state === 'failed' && (
            <Button
              size="sm"
              className="mt-1.5"
              disabled={busy === p.id}
              onClick={() => void resend(p)}
            >
              Send again
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * ADR-081 flag `address_changed_after_label`: the printed label still has the old address.
 * The user checks it and says so; the flag then goes.
 */
export function AddressCheck({ orderId }: { orderId: string }) {
  const { session } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const shipping = !!session?.tabs.includes('shipping');
  const done = async () => {
    setBusy(true);
    const r = await shippingApi.confirmAddressCheck(orderId);
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'It could not be marked as checked. Try again.', tone: 'error' });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['order', orderId] });
    toast({ title: 'Address marked as checked', tone: 'success' });
  };
  return (
    <li className="flex flex-wrap items-start gap-2 text-13">
      <MapPinOff className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-semibold text-danger">Address changed. </span>
        <span className="text-ink">
          The buyer’s address changed after the label was printed. The printed label still has the
          old address. Check it before dispatch.
        </span>
      </p>
      {shipping && (
        <Button size="sm" disabled={busy} onClick={() => void done()}>
          Checked
        </Button>
      )}
    </li>
  );
}

/** The order's packing slip; hidden unless the user has Shipping and the setting is on. */
export function PackingSlipButton({ orderId, orderRef }: { orderId: string; orderRef: string }) {
  const { session, persona } = useAppState();
  const toast = useToast();
  const shipping = !!session?.tabs.includes('shipping');
  const settings = useQuery({
    queryKey: ['shipping', 'settings', persona],
    queryFn: shippingApi.settings,
    enabled: shipping,
  });
  const [busy, setBusy] = useState(false);
  if (!shipping || !settings.data?.packing_slip_enabled) return null;
  return (
    <Button
      icon={<Printer />}
      disabled={busy}
      className={cn(busy && 'opacity-70')}
      onClick={() => {
        setBusy(true);
        void download(shippingApi.packingSlips([orderId]), `packing-slip-${orderRef}.pdf`, () => {
          toast({ title: 'The packing slip could not be downloaded. Try again.', tone: 'error' });
        }).finally(() => {
          setBusy(false);
        });
      }}
    >
      Packing slip
    </Button>
  );
}
