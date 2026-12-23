import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  platformApi,
  type AppSecretName,
  type AppSecretStatus,
  type EbaySigningKey,
  type SecretSlot,
  type SettableSecretName,
} from '../../auth/api.ts';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog, Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatDateTime } from '../../lib/format.ts';
import { CONSOLE, ConsoleFailure, Loading, refusal } from './parts.tsx';
import { SECRET_LABEL, SIGNING_KEY_ERROR } from './rules.ts';

const SECRETS_KEY = [CONSOLE, 'app-secrets'] as const;
const SIGNING_KEY = [CONSOLE, 'ebay-signing-key'] as const;
const SIGNING_KEY_POLL_MS = 10_000;
const SLOT_LABEL: Record<SecretSlot, string> = { current: 'current', next: 'next' };

/**
 * PLAT-4: the platform's own app secrets (LWA, Ads, eBay keyset). Write-only: the list shows the
 * name and when each slot was set, never a value; the form is never prefilled and is cleared after
 * a save. `next` holds a new value during Amazon's 7-day overlap (AMZ-10) until it is promoted.
 */
export function SecretsSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: SECRETS_KEY, queryFn: platformApi.appSecrets });
  const [editing, setEditing] = useState<{ name: SettableSecretName; slot: SecretSlot }>();
  const [promoting, setPromoting] = useState<AppSecretName>();
  const [error, setError] = useState<string>();

  // The Amazon app card above shows the same secret's dates (AMZ-10).
  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: SECRETS_KEY }),
      qc.invalidateQueries({ queryKey: [CONSOLE, 'amazon-app'] }),
      qc.invalidateQueries({ queryKey: SIGNING_KEY }),
    ]);

  const promote = useMutation({
    mutationFn: (name: AppSecretName) => platformApi.promoteAppSecret(name),
    onSuccess: (r, name) => {
      if (r.ok) {
        setError(undefined);
        toast({ title: 'Next value is now current', description: label(name), tone: 'success' });
      } else {
        setError(
          r.status === 409
            ? `${label(name)} has no next value to promote. Set one first.`
            : (refusal(r.status) ?? 'The value could not be promoted. Try again.'),
        );
      }
    },
    onError: () => {
      setError('The value could not be promoted. Try again.');
    },
    onSettled: refresh,
  });

  const save = async (value: string): Promise<boolean | string> => {
    if (!editing) return false;
    const r = await platformApi.setAppSecret(editing.name, editing.slot, value);
    await refresh();
    // Expiry dates follow the set-on date (Amazon's LWA secret: 180 days, PS-033).
    await qc.invalidateQueries({ queryKey: [CONSOLE, 'credential-expiry'] });
    if (r.ok) {
      toast({
        title: `Saved the ${SLOT_LABEL[editing.slot]} value`,
        description: label(editing.name),
        tone: 'success',
      });
      setEditing(undefined);
      return true;
    }
    return refusal(r.status) ?? false;
  };

  return (
    <Card
      title="App secrets"
      aside={<span className="text-xs text-ink-muted">Values are never shown once saved</span>}
    >
      {list.isError ? (
        <ConsoleFailure error={list.error} retry={() => void list.refetch()} />
      ) : list.isPending ? (
        <Loading />
      ) : (
        <>
          {error && (
            <p role="alert" className="px-5 pt-3 text-13 text-danger">
              {error}
            </p>
          )}
          <SimpleTable
            label="App secrets"
            head={[
              { label: 'Secret' },
              { label: 'Current' },
              { label: 'Next' },
              { label: 'Actions', align: 'right' },
            ]}
          >
            {list.data.map((s) => (
              <Tr key={s.name}>
                <Td className="max-w-[280px]">
                  <Stack
                    value={<span className="font-medium">{label(s.name)}</span>}
                    sub={<span className="font-mono">{s.name}</span>}
                  />
                </Td>
                <Td>
                  <SlotDate slot={s.current} />
                </Td>
                <Td>
                  <SlotDate slot={s.next} />
                </Td>
                <Td align="right">
                  <span className="inline-flex flex-wrap justify-end gap-2">
                    <SetButtons name={s.name} onSet={setEditing} onKeyMade={refresh} />
                    {s.next && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={promote.isPending}
                        aria-label={`Promote the next value of ${label(s.name)}`}
                        onClick={() => {
                          setPromoting(s.name);
                        }}
                      >
                        Promote next
                      </Button>
                    )}
                  </span>
                </Td>
              </Tr>
            ))}
          </SimpleTable>
        </>
      )}
      {editing && (
        <Dialog
          open
          size="sm"
          onOpenChange={(o) => {
            if (!o) setEditing(undefined);
          }}
          title={`Set the ${SLOT_LABEL[editing.slot]} value`}
          description={label(editing.name)}
        >
          <SecretValueForm
            slot={editing.slot}
            onSave={save}
            onCancel={() => {
              setEditing(undefined);
            }}
          />
        </Dialog>
      )}
      {promoting && (
        <ConfirmDialog
          open
          onOpenChange={(o) => {
            if (!o) setPromoting(undefined);
          }}
          title={`Promote the next value of ${label(promoting)}?`}
          description="The next value becomes current and the old current value is deleted. Do it once the provider has stopped accepting the old one."
          confirmLabel="Promote next value"
          destructive
          onConfirm={() => {
            promote.mutate(promoting);
          }}
        />
      )}
    </Card>
  );
}

const label = (name: AppSecretName) => SECRET_LABEL[name] ?? name;

/** The buttons that fill a slot. The worker makes the eBay signing key: nobody types it in. */
function SetButtons({
  name,
  onSet,
  onKeyMade,
}: {
  name: AppSecretName;
  onSet: (edit: { name: SettableSecretName; slot: SecretSlot }) => void;
  onKeyMade: () => Promise<unknown>;
}) {
  if (name === 'ebay.signing_key') return <SigningKeyAction onMade={onKeyMade} />;
  return (['current', 'next'] as const).map((slot) => (
    <Button
      key={slot}
      size="sm"
      aria-label={`Set the ${slot} value of ${label(name)}`}
      onClick={() => {
        onSet({ name, slot });
      }}
    >
      Set {slot}
    </Button>
  ));
}

/** What the newest request came to; nothing when the key is simply there. */
function signingKeyNote(k: EbaySigningKey | undefined): string | undefined {
  if (k?.state === 'waiting') return 'Being made. This takes up to 2 minutes.';
  if (k?.state !== 'failed') return undefined;
  return SIGNING_KEY_ERROR[k.error_code ?? ''] ?? 'eBay did not answer. Try again.';
}

/** ADR-108 (5): asks the worker for a new key and waits for it. The key itself is never shown. */
function SigningKeyAction({ onMade }: { onMade: () => Promise<unknown> }) {
  const qc = useQueryClient();
  const key = useQuery({
    queryKey: SIGNING_KEY,
    queryFn: platformApi.ebaySigningKey,
    refetchInterval: (q) => (q.state.data?.state === 'waiting' ? SIGNING_KEY_POLL_MS : false),
  });
  const waiting = key.data?.state === 'waiting';
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) {
      void onMade();
      void qc.invalidateQueries({ queryKey: [CONSOLE, 'credential-expiry'] });
    }
    wasWaiting.current = waiting;
  }, [waiting, onMade, qc]);
  const [error, setError] = useState<string>();
  const ask = useMutation({
    mutationFn: platformApi.requestEbaySigningKey,
    onSuccess: (r) => {
      setError(
        r.ok || r.status === 409
          ? undefined
          : (refusal(r.status) ?? 'The key could not be asked for. Try again.'),
      );
    },
    onError: () => {
      setError('The key could not be asked for. Try again.');
    },
    onSettled: () => qc.invalidateQueries({ queryKey: SIGNING_KEY }),
  });
  const note = signingKeyNote(key.data);
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button
        size="sm"
        disabled={waiting || ask.isPending || key.isPending}
        onClick={() => {
          ask.mutate();
        }}
      >
        Make a new key
      </Button>
      {error ? (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      ) : (
        note && (
          <span
            role="status"
            className={
              key.data?.state === 'failed' ? 'text-xs text-danger' : 'text-xs text-ink-muted'
            }
          >
            {note}
          </span>
        )
      )}
    </span>
  );
}

function SlotDate({ slot }: { slot: AppSecretStatus['current'] }) {
  return slot ? (
    <Stack value={`Set ${formatDateTime(slot.set_at)}`} />
  ) : (
    <span className="text-ink-muted">Not set</span>
  );
}

/**
 * The write-only value field (PLAT-4). It starts empty, is masked, is never saved by the browser
 * and is cleared once the value is saved; a failed save keeps it so the operator can try again.
 */
export function SecretValueForm({
  slot,
  onSave,
  onCancel,
}: {
  slot: SecretSlot;
  /** True when saved; false or a message saying why not. */
  onSave: (value: string) => Promise<boolean | string>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  return (
    <form
      className="flex flex-col gap-4"
      autoComplete="off"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (value.length === 0) {
          setError('Paste the value to save.');
          return;
        }
        if (value.length > 4096) {
          setError('That is longer than 4,096 characters.');
          return;
        }
        setBusy(true);
        setError(undefined);
        void onSave(value)
          .then((ok) => {
            if (ok === true) setValue('');
            else setError(ok === false ? 'The value could not be saved. Try again.' : ok);
          })
          .catch(() => {
            setError('The value could not be saved. Try again.');
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Field
        label="Value"
        hint={
          slot === 'next'
            ? 'Held beside the current value until you promote it.'
            : 'Replaces the current value at once.'
        }
        error={error}
      >
        <Input
          type="password"
          name="app-secret-value"
          // Not a password: "off" plus the managers' own opt-outs, so none offers to save it.
          autoComplete="off"
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          spellCheck={false}
          value={value}
          onChange={setValue}
        />
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save value'}
        </Button>
      </div>
    </form>
  );
}
