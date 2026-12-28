import { useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import {
  ordersApi,
  shippingApi,
  type CarrierAccount,
  type DeskRow,
  type LabelBatch,
} from '../../auth/api.ts';
import { NumberField, parseKg, parseParcels } from '../../components/NumberField.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { formatDateTime, formatInt } from '../../lib/format.ts';
import {
  choiceKey,
  kg,
  parseChoice,
  serviceOptions,
  shipTogetherDefaults,
  splitParcels,
} from './rules.ts';

const field =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';

/**
 * SHP-9 / C3.4: one label for the ticked orders of one buyer. Every member starts ticked; an order
 * can be left out of this label, or taken out of the group for good (ADR-057). The weight starts
 * as the members' items plus one packaging allowance, the service as the highest any member needs;
 * both can be changed. A member that changed meanwhile stops the whole request (409).
 */
export function ShipTogetherDialog({
  groupId,
  members,
  carriers,
  packagingAllowanceG,
  onClose,
  onStarted,
}: {
  groupId: string;
  members: DeskRow[];
  carriers: CarrierAccount[];
  packagingAllowanceG: number;
  onClose: () => void;
  onStarted: (batch: LabelBatch) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  // The group as it now stands: removing a member may give it a new id (ADR-057).
  const [gid, setGid] = useState(groupId);
  const [left, setLeft] = useState<Set<string>>(new Set()); // left out of this label only
  const [removed, setRemoved] = useState<Set<string>>(new Set()); // out of the group for good
  const [asking, setAsking] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const all = members.filter((m) => !removed.has(m.order_id));
  const ticked = all.filter((m) => !left.has(m.order_id));
  const defaults = shipTogetherDefaults(ticked, carriers, packagingAllowanceG);
  const [grams, setGrams] = useState<number | null>(null);
  const [parcels, setParcels] = useState(1);
  const [choice, setChoice] = useState<string | null>(null);
  const chosen = choice ?? (defaults.choice ? choiceKey(defaults.choice) : null);
  const weight = grams ?? defaults.grams;
  const shortened = ticked.some((m) => m.flags.includes('address_shortened'));
  const [checked, setChecked] = useState(false);
  const earliest = ticked.reduce<DeskRow | undefined>(
    (a, m) => (m.ship_by && (!a?.ship_by || m.ship_by < a.ship_by) ? m : a),
    undefined,
  );
  const neededName = defaults.choice
    ? carriers
        .find((c) => c.id === defaults.choice?.carrierId)
        ?.services.find((s) => s.code === defaults.choice?.serviceCode)?.name
    : undefined;

  const remove = async (orderId: string, ref: string) => {
    setBusy(true);
    const r = await ordersApi.removeFromGroup(gid, orderId, reason.trim());
    setBusy(false);
    setAsking(null);
    setReason('');
    if (!r.ok) {
      toast({ title: 'The order could not be removed. Try again.', tone: 'error' });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['shipping', 'desk'] });
    const rest = all.filter((m) => m.order_id !== orderId);
    toast({
      title: `${ref} removed from the group`,
      description:
        rest.length < 2
          ? 'Fewer than two orders are left, so each order now ships on its own.'
          : 'It now ships on its own. The reason is kept in the audit log.',
      tone: 'success',
    });
    if (rest.length < 2) onClose();
    else {
      setRemoved((s) => new Set([...s, orderId]));
      const now = r.body as { id?: string } | undefined;
      if (now?.id) setGid(now.id);
    }
  };

  const submit = async () => {
    if (!chosen) return;
    const c = parseChoice(chosen);
    setBusy(true);
    setError(null);
    const r = await shippingApi.shipTogether({
      group_id: gid,
      order_ids: ticked.map((m) => m.order_id),
      carrier_account_id: c.carrierId,
      service_code: c.serviceCode,
      parcels: splitParcels(weight, parcels),
      ...(shortened ? { confirm_shortened: true } : {}),
    });
    setBusy(false);
    if (r.ok) {
      onStarted(r.body as LabelBatch);
      onClose();
      return;
    }
    const body = r.body as { code?: string; detail?: string } | undefined;
    setError(
      r.status === 409 && body?.code === 'order_changed'
        ? `${body.detail ?? 'An order in this parcel changed.'} Close this and try again.`
        : 'The label could not be asked for. Nothing was bought; try again.',
    );
  };

  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Ship together"
      description="One label and one parcel for the ticked orders. Each order gets the same tracking number on its channel."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={ticked.length < 2 || busy || !chosen || (shortened && !checked)}
            onClick={() => void submit()}
          >
            Create 1 label for {formatInt(ticked.length)} orders
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <ul aria-label="Orders in this parcel" className="rounded-ctl border border-border">
          {all.map((m) => {
            const on = !left.has(m.order_id);
            return (
              <li
                key={m.order_id}
                className="border-b border-divider px-3 py-2 text-13 last:border-0"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={on}
                    aria-label={`Include ${m.order_ref} in this label`}
                    onChange={() => {
                      setLeft((s) => {
                        const n = new Set(s);
                        if (n.has(m.order_id)) n.delete(m.order_id);
                        else n.add(m.order_id);
                        return n;
                      });
                    }}
                  />
                  <span className={cn('ref flex-1 font-medium', !on && 'text-ink-muted')}>
                    {m.order_ref}
                  </span>
                  <span className="num text-ink-muted">
                    {m.item_count} item{m.item_count === 1 ? '' : 's'}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-expanded={asking === m.order_id}
                    onClick={() => {
                      setAsking(asking === m.order_id ? null : m.order_id);
                      setReason('');
                    }}
                  >
                    Remove from group
                  </Button>
                </div>
                {asking === m.order_id && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 pl-7">
                    <label className="sr-only" htmlFor={`why-${m.order_id}`}>
                      Why {m.order_ref} ships on its own
                    </label>
                    <input
                      id={`why-${m.order_id}`}
                      value={reason}
                      maxLength={500}
                      placeholder="Why it ships on its own (no customer details)"
                      onChange={(e) => {
                        setReason(e.target.value);
                      }}
                      className="h-8 min-w-56 flex-1 rounded-ctl border border-border bg-card px-2 text-13 outline-none focus:border-brand-600"
                    />
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy || reason.trim() === ''}
                      onClick={() => void remove(m.order_id, m.order_ref)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {ticked.length < 2 && (
          <p className="flex items-center gap-1.5 text-13 text-ink-muted">
            <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
            Tick at least 2 orders. An order left out ships on its own from the desk as usual.
          </p>
        )}
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-13">
          <dt className="text-ink-muted">Ship by</dt>
          <dd className="num text-right">
            {earliest?.ship_by ? formatDateTime(earliest.ship_by) : '-'}
            <span className="block text-xs text-ink-muted">The earliest ticked order’s</span>
          </dd>
        </dl>
        <Field
          label="Service"
          hint={
            neededName
              ? defaults.tooSlow
                ? `A buyer paid for faster delivery than your carriers offer. ${neededName} is the fastest. You can change it.`
                : `${neededName} is the highest any ticked order needs. You can change it.`
              : 'Choose the carrier and service for this parcel.'
          }
        >
          <select
            aria-label="Service"
            value={chosen ?? ''}
            onChange={(e) => {
              setChoice(e.target.value || null);
            }}
            className={field}
          >
            {!chosen && <option value="">Choose a service</option>}
            {serviceOptions(carriers).map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
                {o.note ? ` (${o.note})` : ''}
              </option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs font-medium text-ink-muted">
            Parcels
            <NumberField
              inputMode="numeric"
              value={parcels}
              format={String}
              parse={parseParcels}
              onCommit={setParcels}
              className={cn(field, 'num mt-1.5 font-normal text-ink')}
            />
          </label>
          <label className="text-xs font-medium text-ink-muted">
            Weight (kg)
            <NumberField
              inputMode="decimal"
              value={weight}
              format={kg}
              parse={parseKg}
              onCommit={setGrams}
              className={cn(field, 'num mt-1.5 font-normal text-ink')}
            />
          </label>
          <p className="col-span-2 text-xs text-ink-muted">
            The ticked orders’ items plus one packaging allowance ({formatInt(packagingAllowanceG)}{' '}
            g).
          </p>
        </div>
        {shortened && (
          <label className="flex items-start gap-2 text-13">
            <input
              type="checkbox"
              className="mt-0.5 size-4"
              checked={checked}
              onChange={(e) => {
                setChecked(e.target.checked);
              }}
            />
            An address in this parcel was shortened for the carrier. I checked it.
          </label>
        )}
        {error && (
          <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
