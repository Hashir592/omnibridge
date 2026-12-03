import { useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { shippingApi, type LabelFormat, type ShippingSettings } from '../../auth/api.ts';
import { TabGate } from '../../components/TabGate.tsx';
import { Button } from '../../kit/Button.tsx';
import { Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { ShippingNav, useShippingBasics } from './parts.tsx';
import { LABEL_FORMAT } from './rules.ts';

/** Shipping settings: anyone with the Shipping tab reads them, admins change them. */
export function ShippingSettingsPage() {
  return (
    <TabGate tab="shipping">
      <SettingsPage />
    </TabGate>
  );
}

const input =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600 disabled:bg-surface disabled:text-ink-muted';

function SettingsPage() {
  const { settings } = useShippingBasics();
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[760px] px-4 pt-3 pb-12 lg:px-6">
        <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">
          Shipping settings
        </h1>
        <div className="mt-2 mb-5">
          <ShippingNav />
        </div>
        {settings.isError ? (
          <p className="flex items-center gap-1.5 text-13 text-danger">
            <TriangleAlert className="size-4" aria-hidden /> The settings could not load. Try again.
          </p>
        ) : settings.data ? (
          <Form key={JSON.stringify(settings.data)} saved={settings.data} />
        ) : (
          <div aria-busy className="h-40" />
        )}
      </div>
    </div>
  );
}

function Form({ saved }: { saved: ShippingSettings }) {
  const { session } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = !!session?.user.isAdmin;
  const [s, setS] = useState(saved);
  const [packaging, setPackaging] = useState(String(saved.packaging_allowance_g));
  const [hold, setHold] = useState(String(saved.tracking_hold_minutes));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const p = Number(packaging);
    const h = Number(hold);
    if (!Number.isInteger(p) || p < 0 || p > 50_000) {
      setError('Packaging is a whole number of grams, up to 50,000.');
      return;
    }
    if (!Number.isInteger(h) || h < 0 || h > 240) {
      setError('The tracking hold is 0 to 240 minutes.');
      return;
    }
    setError(null);
    setBusy(true);
    const r = await shippingApi.saveSettings({
      ...s,
      packaging_allowance_g: p,
      tracking_hold_minutes: h,
    });
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'The settings could not be saved. Try again.', tone: 'error' });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['shipping'] });
    toast({ title: 'Shipping settings saved', tone: 'success' });
  };

  return (
    <form
      className="flex flex-col gap-5 rounded-card border border-border bg-card p-5 shadow-card"
      onSubmit={(e) => {
        e.preventDefault();
        if (admin) void save();
      }}
    >
      {!admin && <p className="text-13 text-ink-muted">Only an admin can change these settings.</p>}
      <Field label="Label format" hint="How labels print: thermal printer or A4 paper.">
        <select
          aria-label="Label format"
          disabled={!admin}
          value={s.label_format}
          onChange={(e) => {
            setS({ ...s, label_format: e.target.value as LabelFormat });
          }}
          className={input}
        >
          {(Object.keys(LABEL_FORMAT) as LabelFormat[]).map((f) => (
            <option key={f} value={f}>
              {LABEL_FORMAT[f]}
            </option>
          ))}
        </select>
      </Field>
      <Field
        label="Packaging allowance (grams)"
        hint="Added once to every parcel's weight on top of the items."
      >
        <input
          aria-label="Packaging allowance (grams)"
          inputMode="numeric"
          disabled={!admin}
          value={packaging}
          onChange={(e) => {
            setPackaging(e.target.value);
          }}
          className={input}
        />
      </Field>
      <Field
        label="Tracking hold (minutes)"
        hint="Tracking goes to the channel this long after the label. Until then, voiding the label undoes everything."
      >
        <input
          aria-label="Tracking hold (minutes)"
          inputMode="numeric"
          disabled={!admin}
          value={hold}
          onChange={(e) => {
            setHold(e.target.value);
          }}
          className={input}
        />
      </Field>
      <label className="flex items-start gap-2.5 text-13">
        <input
          type="checkbox"
          className="mt-0.5 size-4"
          disabled={!admin}
          checked={s.auto_dispatch_on_label}
          onChange={(e) => {
            setS({ ...s, auto_dispatch_on_label: e.target.checked });
          }}
        />
        <span>
          <span className="font-medium">Mark orders dispatched when the label is created</span>
          <span className="block text-xs text-ink-muted">
            Stock is taken off and tracking is queued for the channel.
          </span>
        </span>
      </label>
      <label className="flex items-start gap-2.5 text-13">
        <input
          type="checkbox"
          className="mt-0.5 size-4"
          disabled={!admin}
          checked={s.packing_slip_enabled}
          onChange={(e) => {
            setS({ ...s, packing_slip_enabled: e.target.checked });
          }}
        />
        <span>
          <span className="font-medium">Packing slips</span>
          <span className="block text-xs text-ink-muted">
            When off, the Packing slips button is hidden everywhere.
          </span>
        </span>
      </label>
      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-13 text-danger">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {error}
        </p>
      )}
      {admin && (
        <div>
          <Button type="submit" variant="primary" disabled={busy}>
            Save settings
          </Button>
        </div>
      )}
    </form>
  );
}
