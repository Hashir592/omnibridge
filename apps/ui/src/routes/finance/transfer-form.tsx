/**
 * Writing a transfer (ICT-1) and changing one (ICT-4). VAT is never typed or sent: each line says
 * its rate and the server works it out. A change needs a reason, which the history keeps for good.
 */
import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { Button, IconButton } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Sheet } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { todayLondon } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import { penceToPounds } from '../catalogue/rules.ts';
import {
  figuresApi,
  type TransferDetail,
  type TransferType,
  type TransferVat,
} from './figures-api.ts';
import { codeOf, useRefresh, useSaved } from './figures-parts.tsx';
import {
  EMPTY_LINE,
  TRANSFER_TYPE,
  TRANSFER_VAT,
  isAsSent,
  transferBody,
  type LineForm,
  type TransferForm,
} from './figures-rules.ts';
import { CompanyField, Grid, InlineError, TextArea, useCompanies, useSubmit } from './parts.tsx';
import { poundsToPence, REASON_MIN } from './rules.ts';

const options = <V extends string>(labels: Record<V, string>) =>
  (Object.entries(labels) as Array<[V, string]>).map(([value, label]) => ({ value, label }));

function formOf(t: TransferDetail): TransferForm {
  return {
    type: t.type,
    date: t.transfer_date,
    from: t.from_company_id,
    to: t.to_company_id,
    description: t.description,
    lines: t.lines.map((l) => ({
      description: l.description,
      net: penceToPounds(l.net_pence),
      vat: l.vat_treatment,
    })),
  };
}

const NEW: TransferForm = {
  type: 'fulfilment_service',
  date: null,
  from: null,
  to: null,
  description: '',
  lines: [EMPTY_LINE],
};
/** The most lines one transfer may have, as the server says. */
const MAX_LINES = 50;

export function TransferSheet({
  transfer: t,
  onClose,
  onSaved,
}: {
  /** The one to change, as it is now; none writes a new one. */
  transfer?: TransferDetail | undefined;
  onClose: () => void;
  onSaved?: (t: TransferDetail) => void;
}) {
  const { name } = useCompanies();
  const refresh = useRefresh();
  const saved = useSaved();
  const s = useSubmit<TransferDetail>();
  const [form, setForm] = useState<TransferForm>(() =>
    t ? formOf(t) : { ...NEW, date: todayLondon() },
  );
  const [reason, setReason] = useState('');
  /** The version the form was filled from, or the newer one the user was told about. */
  const [version, setVersion] = useState(t?.version ?? 0);
  // The same one when the request is tried again, so a lost answer never makes a second transfer.
  const [clientRef] = useState(() => crypto.randomUUID());
  /** An earlier try that was saved without an answer, with other values than the form has now. */
  const [earlier, setEarlier] = useState<TransferDetail | null>(null);
  const set = (patch: Partial<TransferForm>) => {
    setForm((f) => ({ ...f, ...patch }));
  };
  const setLine = (at: number, patch: Partial<LineForm>) => {
    set({ lines: form.lines.map((l, i) => (i === at ? { ...l, ...patch } : l)) });
  };
  const net = form.lines.reduce((sum, l) => sum + (poundsToPence(l.net) ?? 0), 0);
  // A refusal of one line stands at that line; this one is about all of them together.
  const linesError = Object.keys(s.errors).some((k) => k.startsWith('lines.'))
    ? undefined
    : s.errors.lines;
  const changedMeanwhile = t !== undefined && t.version !== version;

  const save = () => {
    const r = transferBody(form);
    const short = t !== undefined && reason.trim().length < REASON_MIN;
    if (!r.ok || short) {
      s.setErrors({
        ...(r.ok ? {} : r.errors),
        ...(short ? { reason: `Write at least ${String(REASON_MIN)} characters` } : {}),
      });
      return;
    }
    const { from_company_id, to_company_id, ...rest } = r.body;
    void s.submit(
      () =>
        t
          ? figuresApi.updateTransfer(t.id, {
              ...rest,
              expected_version: t.version,
              reason: reason.trim(),
            })
          : figuresApi.createTransfer({
              ...rest,
              from_company_id,
              to_company_id,
              client_ref: clientRef,
            }),
      'The transfer could not be saved. Try again.',
      (b) => {
        if (!t && !isAsSent(b, r.body)) {
          setEarlier(b);
          refresh();
          return;
        }
        saved(t ? 'Transfer changed' : `Transfer ${b.reference ?? ''} recorded`);
        onSaved?.(b);
        onClose();
      },
      (reply) => {
        if (codeOf(reply) !== 'version_conflict') return false;
        // Read it again behind the form: what the user typed stays.
        refresh();
        return false;
      },
    );
  };

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={t ? 'Change this transfer' : 'New transfer'}
      description={
        t
          ? `${name(t.from_company_id) ?? 'One company'} charges ${name(t.to_company_id) ?? 'another'}. The companies cannot be changed: delete it and write another.`
          : 'What one of your companies charges another. Both get it in their books, with a PDF.'
      }
      footer={
        <>
          <Button onClick={onClose} disabled={s.busy}>
            {earlier ? 'Close' : 'Cancel'}
          </Button>
          {!earlier && (
            <Button
              variant="primary"
              busy={s.busy}
              onClick={() => {
                if (changedMeanwhile) setVersion(t.version);
                save();
              }}
            >
              {t ? 'Save change' : 'Save transfer'}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {changedMeanwhile && (
          <InlineError>
            Somebody else changed this transfer meanwhile. What you typed is still here: check it,
            then save again to put it over theirs.
          </InlineError>
        )}
        {!t && (
          <Grid>
            <CompanyField
              label="Charged by"
              value={form.from}
              onChange={(from) => {
                set({ from });
              }}
              error={s.errors.from_company_id}
            />
            <CompanyField
              label="Paid by"
              value={form.to}
              onChange={(to) => {
                set({ to });
              }}
              error={s.errors.to_company_id}
              {...(form.from ? { exclude: form.from } : {})}
            />
          </Grid>
        )}
        <Grid>
          <Field label="Type" required error={s.errors.type}>
            <Select
              options={options(TRANSFER_TYPE)}
              value={form.type}
              onChange={(v) => {
                if (v) set({ type: v as TransferType });
              }}
            />
          </Field>
          <Field label="Date" required error={s.errors.transfer_date}>
            <DatePicker
              value={form.date}
              onChange={(date) => {
                set({ date });
              }}
            />
          </Field>
        </Grid>
        <Field label="What it is for" required error={s.errors.description}>
          <Input
            value={form.description}
            onChange={(description) => {
              set({ description });
            }}
            maxLength={500}
          />
        </Field>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-13 font-medium">Lines</legend>
          {form.lines.map((l, i) => {
            const at = String(i);
            const n = String(i + 1);
            return (
              <div
                key={at}
                role="group"
                aria-label={`Line ${n}`}
                className="flex flex-col gap-3 border-t border-divider pt-3 first-of-type:border-0 first-of-type:pt-0"
              >
                <div className="flex items-end gap-2">
                  <Field
                    label={`Line ${n}`}
                    className="flex-1"
                    error={s.errors[`lines.${at}.description`]}
                  >
                    <Input
                      value={l.description}
                      onChange={(description) => {
                        setLine(i, { description });
                      }}
                      maxLength={200}
                      placeholder="Description"
                    />
                  </Field>
                  {form.lines.length > 1 && (
                    <IconButton
                      label={`Remove line ${n}`}
                      icon={<X />}
                      onClick={() => {
                        set({ lines: form.lines.filter((_, x) => x !== i) });
                      }}
                    />
                  )}
                </div>
                <Grid>
                  <Field label="Net (£)" error={s.errors[`lines.${at}.net_pence`]}>
                    <Input
                      value={l.net}
                      onChange={(v) => {
                        setLine(i, { net: v });
                      }}
                      inputMode="decimal"
                      placeholder="0.00"
                      className="num"
                    />
                  </Field>
                  <Field label="VAT">
                    <Select
                      options={options(TRANSFER_VAT)}
                      value={l.vat}
                      onChange={(v) => {
                        if (v) setLine(i, { vat: v as TransferVat });
                      }}
                    />
                  </Field>
                </Grid>
              </div>
            );
          })}
          <div className="flex items-center justify-between gap-3">
            {form.lines.length < MAX_LINES ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<Plus />}
                onClick={() => {
                  set({ lines: [...form.lines, EMPTY_LINE] });
                }}
              >
                Add a line
              </Button>
            ) : (
              <span />
            )}
            <span className="num text-13">
              Net <span className="font-medium">{formatPence(net)}</span>
              <span className="text-ink-muted"> · VAT is worked out when you save</span>
            </span>
          </div>
          {linesError && <InlineError>{linesError}</InlineError>}
        </fieldset>
        {t && (
          <TextArea
            label="Reason for the change"
            value={reason}
            onChange={setReason}
            maxLength={500}
            error={s.errors.reason}
            hint={`At least ${String(REASON_MIN)} characters. The transfer’s history keeps it for good.`}
          />
        )}
        {earlier && (
          <InlineError>
            Your first try was saved after all, as {earlier.reference ?? 'a transfer'} with{' '}
            {formatPence(earlier.net_pence)} net. What you changed since then is not in it. Close
            this, open that transfer in the list, and have an admin change it there.
          </InlineError>
        )}
        {s.refusal && !changedMeanwhile && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Sheet>
  );
}
