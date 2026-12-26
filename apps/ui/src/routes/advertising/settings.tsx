import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ApiProblem } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { InlineError } from '../catalogue/parts.tsx';
import { adsApi, type AdsSettings, type AdsSettingsInput } from './api.ts';
import { Failed } from './parts.tsx';
import { amount, pounds } from './rules.ts';

/** AD-4, AD-5 and the two brakes on the rules. Admins only. */
export function AdsSettingsDialog({ onClose }: { onClose: () => void }) {
  const q = useQuery({ queryKey: ['ads', 'settings'], queryFn: adsApi.settings, staleTime: 0 });
  // The form starts from a fresh read, never from an older one the cache still holds. A later read,
  // as after an edit, must not take away what is typed.
  if (q.data && q.isFetchedAfterMount) return <Form s={q.data} onClose={onClose} />;
  return (
    <Dialog
      open
      title="Advertising settings"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      {q.isError ? (
        <Failed what="The settings" retry={() => void q.refetch()} />
      ) : (
        <div aria-busy className="h-60" />
      )}
    </Dialog>
  );
}

type Key = Exclude<keyof AdsSettings, 'version'>;
const FIELDS: Array<{ key: Key; label: string; hint: string; low: number; high: number }> = [
  {
    key: 'negative_min_spend_pence',
    label: 'Negative finder: least spend in pounds',
    hint: 'A term shows once it cost this much without an order.',
    low: 1,
    high: 100_000,
  },
  {
    key: 'negative_days',
    label: 'Negative finder: days',
    hint: 'The days its spend and orders are added up over, 7 to 90.',
    low: 7,
    high: 90,
  },
  {
    key: 'provisional_days',
    label: 'Provisional days',
    hint: 'The last days are read again every day, because Amazon still corrects them. 3 to 30.',
    low: 3,
    high: 30,
  },
  {
    key: 'rule_wait_days',
    label: 'Rules: days between changes',
    hint: 'A rule leaves an item alone for this long after it changed it. 1 to 60.',
    low: 1,
    high: 60,
  },
  {
    key: 'rule_max_changes',
    label: 'Rules: most changes in a run',
    hint: 'A run that wants more changes makes none. 1 to 1,000.',
    low: 1,
    high: 1_000,
  },
];

function Form({ s, onClose }: { s: AdsSettings; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [typed, setTyped] = useState<Record<Key, string>>(() => ({
    negative_min_spend_pence: pounds(s.negative_min_spend_pence),
    negative_days: String(s.negative_days),
    provisional_days: String(s.provisional_days),
    rule_wait_days: String(s.rule_wait_days),
    rule_max_changes: String(s.rule_max_changes),
  }));
  const [errors, setErrors] = useState<Partial<Record<Key, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const bad: Partial<Record<Key, string>> = {};
    const body = { expected_version: s.version } as AdsSettingsInput;
    for (const f of FIELDS) {
      const t = typed[f.key].trim();
      if (f.key === 'negative_min_spend_pence') {
        const a = amount(t, [f.low, f.high]);
        if (a.pence === undefined) bad[f.key] = a.error;
        else body[f.key] = a.pence;
      } else if (/^\d{1,4}$/.test(t) && Number(t) >= f.low && Number(t) <= f.high)
        body[f.key] = Number(t);
      else bad[f.key] = `A whole number from ${String(f.low)} to ${String(f.high)}`;
    }
    setErrors(bad);
    if (Object.keys(bad).length > 0) return;
    setBusy(true);
    const r = await adsApi.saveSettings(body).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setFailure(
        (r?.body as ApiProblem | undefined)?.code === 'version_conflict'
          ? 'Somebody else changed the settings. Close this and open it again to see them.'
          : 'The settings could not be saved. Try again in a few minutes.',
      );
      return;
    }
    void qc.invalidateQueries({ queryKey: ['ads'] });
    toast({ title: 'Advertising settings saved', tone: 'success' });
    onClose();
  };
  return (
    <Dialog
      open
      title="Advertising settings"
      description="They apply to every Ads profile of the workspace."
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save settings
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {FIELDS.map((f) => (
          <Field key={f.key} label={f.label} hint={f.hint} error={errors[f.key]}>
            <Input
              inputMode="decimal"
              value={typed[f.key]}
              onChange={(v) => {
                setTyped((t) => ({ ...t, [f.key]: v }));
              }}
            />
          </Field>
        ))}
        {failure && <InlineError>{failure}</InlineError>}
      </div>
    </Dialog>
  );
}
