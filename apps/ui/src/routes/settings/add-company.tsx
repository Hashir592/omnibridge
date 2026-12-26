import { useQueryClient } from '@tanstack/react-query';
import { CircleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { setupApi, setupQuery } from '../../auth/onboarding.ts';
import { CompanyFields, FieldGroup } from '../../components/CompanyFields.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { useToast } from '../../kit/Toast.tsx';
import {
  COMPANY_ERROR_FIELDS,
  companyBody,
  emptyCompany,
  serverErrors,
  VAT_PERIOD,
  type CompanyDraft,
  type CompanyErrors,
  type VatPeriod,
} from '../../lib/companyForm.ts';

/** Same draft, validation and payload as the operator's company form. */
export function AddCompany({ onClose }: { onClose: () => void }) {
  const { session } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(() =>
    emptyCompany(session?.companies.map((c) => c.badgeColour.toUpperCase())),
  );
  const [errors, setErrors] = useState<CompanyErrors>({});
  const save = useWrite<{ id: string }>(() => undefined);
  const first = session?.companies.length === 0;
  const set = (patch: Partial<CompanyDraft>) => {
    if (!save.busy) setDraft((d) => ({ ...d, ...patch }));
  };
  useEffect(() => {
    form.current?.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
  }, [errors]);
  const submit = () => {
    const checked = companyBody(draft);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    void save.run(
      async () => {
        try {
          return await setupApi.add(checked.body);
        } finally {
          // Even if the reply was lost the company may exist. Read the authoritative lists.
          await Promise.all(
            [['auth-session'], ['companies'], setupQuery.queryKey].map((queryKey) =>
              qc.invalidateQueries({ queryKey }),
            ),
          );
        }
      },
      'The server did not answer. Check Companies before adding it again.',
      (r) => {
        if (r.ok) {
          toast({ tone: 'success', title: 'Company added' });
          onClose();
          return undefined;
        }
        const fields = serverErrors(r, COMPANY_ERROR_FIELDS);
        if (Object.keys(fields).length) {
          setErrors(fields);
          return undefined;
        }
        if (r.status === 401) return 'Your session has ended. Sign in again.';
        if (r.status === 403) return 'Only a workspace admin can add a company.';
        if (r.status === 409)
          return 'This workspace cannot take another company. Check its status.';
        return 'Could not add the company. Check the details and try again.';
      },
    );
  };
  return (
    <Dialog
      open
      size="xl"
      title="Add company"
      onOpenChange={(open) => {
        if (!open && !save.busy) onClose();
      }}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {save.error && (
            <span role="alert" className="mr-auto flex items-start gap-2 text-13 text-danger">
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              {save.error}
            </span>
          )}
          <Button disabled={save.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} busy={save.busy} variant="primary">
            Add company
          </Button>
        </div>
      }
    >
      <form
        ref={form}
        id={formId}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <CompanyFields draft={draft} set={set} errors={errors}>
          <FieldGroup title="VAT" note="Check the registration certificate.">
            <Field label="VAT quarters" className="sm:col-span-2">
              <Select
                options={Object.entries(VAT_PERIOD).map(([value, label]) => ({ value, label }))}
                value={draft.vatPeriod}
                onChange={(value) => {
                  if (value) set({ vatPeriod: value as VatPeriod });
                }}
              />
            </Field>
          </FieldGroup>
          <FieldGroup
            title="Roles"
            note={
              first
                ? 'The first company starts with both roles.'
                : 'Choose the work this company does.'
            }
          >
            {(
              [
                ['purchasing', 'Purchasing company', 'Buys stock and records bills.'],
                ['fulfilment', 'Fulfilment provider', 'Packs and ships orders.'],
              ] as const
            ).map(([key, label, note]) => (
              <label key={key} className="flex items-start gap-2 text-13">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0"
                  checked={draft[key] ?? first}
                  onChange={(e) => {
                    set({ [key]: e.target.checked });
                  }}
                />
                <span>
                  <span className="block font-medium">{label}</span>
                  <span className="text-xs text-ink-muted">{note}</span>
                </span>
              </label>
            ))}
          </FieldGroup>
        </CompanyFields>
      </form>
    </Dialog>
  );
}
