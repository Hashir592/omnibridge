/**
 * Settings, Edit company (T-0326: TEN-2), for admins. The same fields as the console's Add company;
 * the VAT quarters and the roles are not changed here, and the server refuses them.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { companiesApi, type CompanyDetail } from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { CompanyFields, FieldGroup } from '../../components/CompanyFields.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SaveForm, useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import {
  COMPANY_ERROR_FIELDS,
  companyEdit,
  draftOf,
  serverErrors,
  VAT_PERIOD,
  type CompanyErrors,
} from '../../lib/companyForm.ts';

export function EditCompany({ companyId, onClose }: { companyId: string; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const company = useQuery({
    queryKey: ['company', companyId],
    queryFn: () => companiesApi.get(companyId),
    // Always the stored state: a form filled from an old copy would undo someone else's edit.
    gcTime: 0,
    staleTime: Infinity,
  });
  return (
    <div className="flex flex-col gap-3">
      <div>
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="inline-flex h-8 items-center gap-1.5 rounded-ctl text-13 font-medium text-ink-muted hover:text-ink disabled:pointer-events-none disabled:opacity-50"
        >
          <ArrowLeft className="size-4" aria-hidden />
          Companies
        </button>
      </div>
      {company.data ? (
        <EditForm company={company.data} onSaving={setSaving} onClose={onClose} />
      ) : (
        <Card>
          {company.isError ? (
            <ErrorState
              title="This company could not load"
              body="The server did not answer. Try again."
              action={{ label: 'Try again', onClick: () => void company.refetch() }}
            />
          ) : company.isPending ? (
            <LoadingRows rows={5} />
          ) : (
            <EmptyState
              title="This company is not here"
              body="The link may be wrong. Pick the company from the list."
              action={{ label: 'Show companies', onClick: onClose }}
            />
          )}
        </Card>
      )}
    </div>
  );
}

function EditForm({
  company,
  onSaving,
  onClose,
}: {
  company: CompanyDetail;
  onSaving: (busy: boolean) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState(() => draftOf(company));
  const [errors, setErrors] = useState<CompanyErrors>({});
  const [invalid, setInvalid] = useState(0);
  const w = useWrite<CompanyDetail>(onSaving);

  const refuse = (e: CompanyErrors) => {
    setErrors(e);
    setInvalid((n) => n + 1);
  };
  const save = () => {
    const r = companyEdit(draft);
    if (!r.ok) {
      refuse(r.errors);
      return;
    }
    setErrors({});
    void w.run(
      async () => {
        const reply = await companiesApi.update(company.id, r.body);
        if (reply.ok) {
          // The name and colour show in the lists and in the company switcher.
          void qc.invalidateQueries({ queryKey: ['companies'] });
          void qc.invalidateQueries({ queryKey: ['auth-session'] });
        }
        return reply;
      },
      'The server did not answer, so the changes may not be saved. Save again: it does no harm.',
      (reply) => {
        if (reply.ok) {
          toast({ tone: 'success', title: `${r.body.trading_name} saved` });
          onClose();
          return undefined;
        }
        const fields = serverErrors(reply, COMPANY_ERROR_FIELDS);
        if (Object.keys(fields).length > 0) {
          refuse(fields);
          return undefined;
        }
        if (reply.status === 401) return 'Your session has ended. Sign in again to make changes.';
        if (reply.status === 403) return 'Only an admin of this workspace can edit a company.';
        if (reply.status === 404) return 'This company is no longer here.';
        return 'The changes could not be saved. Try again.';
      },
    );
  };

  return (
    <SaveForm
      title={`Edit ${company.trading_name}`}
      error={w.error}
      invalid={invalid}
      onSubmit={save}
      footer={
        <>
          <Button disabled={w.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={w.busy}>
            Save changes
          </Button>
        </>
      }
    >
      <CompanyFields
        draft={draft}
        set={(patch) => {
          setDraft({ ...draft, ...patch });
        }}
        errors={errors}
        storedColour={draftOf(company).colour}
      >
        <FieldGroup title="VAT quarters" note="Cannot be changed here.">
          <p className="text-13 sm:col-span-2">{VAT_PERIOD[company.vat_period]}</p>
        </FieldGroup>
      </CompanyFields>
    </SaveForm>
  );
}
