/**
 * Setting up a client in the console (T-0326: PLAT-2, TEN-2, TEN-7): a workspace, its companies,
 * then its first admin. One path of three steps, each offering the next. Every step saves on its
 * own, so leaving halfway is safe: "Set up" on the workspace list opens it again.
 *
 * PLAT-3: the server gives the console the number of companies and of open invites, never a name or
 * an address, so this page can only name what was added while it is open.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Check, CircleCheck, Plus } from 'lucide-react';
import { useState } from 'react';
import { platformApi, type ApiProblem, type ApiReply } from '../../auth/api.ts';
import { Card } from '../../components/Card.tsx';
import { CompanyFields, FieldGroup } from '../../components/CompanyFields.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { SaveForm, useWrite } from '../../components/SaveForm.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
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
import { ConsoleFailure, refusal } from './parts.tsx';
import { counted, limitOf, looksLikeEmail, type SetupStep } from './rules.ts';
import { WORKSPACES_KEY } from './workspaces.tsx';

interface AddedCompany {
  id: string;
  name: string;
  colour: string;
}

type Go = (workspaceId: string, step: SetupStep, replace: boolean) => void;

export function SetupSection({
  target,
  step,
  onStep,
  onLeave,
}: {
  /** `new`, or the id of the workspace being set up. */
  target: string;
  step: SetupStep;
  onStep: Go;
  onLeave: () => void;
}) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: WORKSPACES_KEY, queryFn: platformApi.workspaces });
  const recount = () => void qc.invalidateQueries({ queryKey: WORKSPACES_KEY });
  // What this page did, by workspace. It outlives the steps, so going back loses nothing typed.
  const [created, setCreated] = useState<{ id: string; name: string }>();
  const [added, setAdded] = useState<Record<string, AddedCompany[]>>({});
  const [invited, setInvited] = useState<Record<string, string | undefined>>({});
  const [company, setCompany] = useState<CompanyDraft>(() => emptyCompany());
  // While a step saves, its answer needs somewhere to appear: nothing here leads away from it.
  const [saving, setSaving] = useState(false);

  const found = list.data?.find((w) => w.id === target);
  // Just created: the list may not have it yet.
  const name = found?.name ?? (created?.id === target ? created.name : undefined);
  const companies = added[target] ?? [];
  // The list may be a moment behind what was added here.
  const total = Math.max(found?.counts.companies ?? 0, companies.length);
  const openInvites = found?.counts.open_invites ?? 0;
  // The last admin can never be removed (PERM-7), so a workspace with users has one.
  const hasAdmin = (found?.counts.users ?? 0) > 0;

  const back = (
    <button
      type="button"
      onClick={onLeave}
      disabled={saving}
      className="inline-flex h-8 items-center gap-1.5 rounded-ctl text-13 font-medium text-ink-muted hover:text-ink disabled:pointer-events-none disabled:opacity-50"
    >
      <ArrowLeft className="size-4" aria-hidden />
      Workspaces
    </button>
  );

  if (target !== 'new' && name === undefined) {
    return (
      <div className="flex flex-col gap-3">
        <div>{back}</div>
        <Card>
          {list.isError ? (
            <ConsoleFailure error={list.error} retry={() => void list.refetch()} />
          ) : list.isPending ? (
            <LoadingRows rows={3} />
          ) : (
            <EmptyState
              title="This workspace is not here"
              body="The link may be wrong. Pick the workspace from the list."
              action={{ label: 'Show workspaces', onClick: onLeave }}
            />
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div>{back}</div>
      <h2 className="text-lg leading-6 font-semibold tracking-[-0.01em]">
        {name === undefined
          ? 'New workspace'
          : hasAdmin
            ? `Add a company to ${name}`
            : `Set up ${name}`}
      </h2>
      <div className="grid items-start gap-5 lg:grid-cols-[240px_minmax(0,1fr)]">
        <Steps
          step={step}
          named={name !== undefined}
          companies={total}
          hasAdmin={hasAdmin}
          invited={invited[target] !== undefined || openInvites > 0}
          locked={saving}
          onPick={(s) => {
            onStep(target, s, false);
          }}
        />
        {found?.status === 'archived' ? (
          <Card>
            <EmptyState
              title="This workspace is archived"
              body="Archive is final, so nothing can be added to it. Create a new workspace instead."
              action={{ label: 'Show workspaces', onClick: onLeave }}
            />
          </Card>
        ) : step === 'workspace' ? (
          <WorkspaceStep
            onSaving={setSaving}
            onCreated={(ws) => {
              setCreated(ws);
              // Replaces "new" in the address: Back must not offer to create it twice.
              onStep(ws.id, 'companies', true);
            }}
          />
        ) : step === 'companies' ? (
          <CompaniesStep
            key={target}
            onSaving={setSaving}
            workspaceId={target}
            added={companies}
            total={total}
            draft={company}
            setDraft={setCompany}
            onAdded={(c) => {
              const now = [...companies, c];
              setAdded((prev) => ({ ...prev, [target]: now }));
              setCompany(emptyCompany(now.map((x) => x.colour)));
            }}
            recount={recount}
            hasAdmin={hasAdmin}
            onNext={() => {
              if (hasAdmin) onLeave();
              else onStep(target, 'admin', false);
            }}
          />
        ) : (
          <AdminStep
            key={target}
            onSaving={setSaving}
            hasAdmin={hasAdmin}
            workspaceId={target}
            invited={invited[target]}
            onInvited={(email) => {
              setInvited((prev) => ({ ...prev, [target]: email }));
            }}
            openInvites={openInvites}
            onTakenBack={() => {
              setInvited((prev) => ({ ...prev, [target]: undefined }));
            }}
            recount={recount}
            onDone={onLeave}
          />
        )}
      </div>
    </div>
  );
}

/* ---------- the steps list ---------- */

function Steps({
  step,
  named,
  companies,
  hasAdmin,
  invited,
  locked,
  onPick,
}: {
  step: SetupStep;
  named: boolean;
  companies: number;
  hasAdmin: boolean;
  invited: boolean;
  locked: boolean;
  onPick: (s: SetupStep) => void;
}) {
  const items: Array<{ key: SetupStep; label: string; note: string; done: boolean }> = [
    {
      key: 'workspace',
      label: 'Workspace',
      note: named ? 'Created' : 'Name and limits',
      done: named,
    },
    {
      key: 'companies',
      label: 'Companies',
      note: companies > 0 ? counted(companies, 'company', 'companies') : 'Add at least one',
      done: companies > 0,
    },
    {
      key: 'admin',
      label: 'First admin',
      note: hasAdmin ? 'Has an admin' : invited ? 'Invited' : 'Invite by email',
      done: hasAdmin || invited,
    },
  ];
  return (
    <ol
      aria-label="Set-up steps"
      className="flex gap-1 overflow-x-auto rounded-card border border-border bg-card p-1.5 shadow-card lg:flex-col"
    >
      {items.map((s, i) => {
        const here = s.key === step;
        return (
          <li key={s.key} className="min-w-[150px] flex-1 lg:min-w-0">
            <button
              type="button"
              aria-current={here ? 'step' : undefined}
              // The workspace step is done once; the others need a workspace.
              disabled={!here && (locked || s.key === 'workspace' || !named)}
              onClick={() => {
                if (!here) onPick(s.key);
              }}
              className={cn(
                'flex w-full items-center gap-3 rounded-ctl px-2.5 py-2 text-left',
                here ? 'bg-selected' : 'enabled:hover:bg-hover',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'num grid size-6 shrink-0 place-items-center rounded-full border text-xs font-semibold',
                  s.done || here
                    ? 'border-side bg-side text-white'
                    : 'border-border bg-card text-ink-muted',
                )}
              >
                {s.done ? <Check className="size-3.5" /> : i + 1}
              </span>
              <span className="min-w-0">
                <span className={cn('block text-13 font-medium', !here && 'text-ink-muted')}>
                  {s.label}
                </span>
                <span className="block truncate text-xs text-ink-muted">{s.note}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/* ---------- shared by the three forms ---------- */

/** Text for an answer the console cannot fix, the same in each step. */
function commonRefusal(r: ApiReply<unknown>, fallback: string): string {
  if (r.status === 404) return 'This workspace no longer exists.';
  return refusal(r.status) ?? fallback;
}

/** Sends a write, then reads the counts again: also with no answer, so what was saved shows. */
async function thenCount<T>(write: Promise<T>, recount: () => void): Promise<T> {
  try {
    return await write;
  } finally {
    recount();
  }
}

/* ---------- 1. the workspace ---------- */

const WORKSPACE_ERROR_FIELDS = ['name', 'max_users', 'max_channel_accounts'];

function WorkspaceStep({
  onSaving,
  onCreated,
}: {
  onSaving: (busy: boolean) => void;
  onCreated: (ws: { id: string; name: string }) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [users, setUsers] = useState('');
  const [accounts, setAccounts] = useState('');
  const [errors, setErrors] = useState<CompanyErrors>({});
  const [invalid, setInvalid] = useState(0);
  const w = useWrite<{ id: string }>(onSaving);

  const refuse = (e: CompanyErrors) => {
    setErrors(e);
    setInvalid((n) => n + 1);
  };
  const save = () => {
    const maxUsers = limitOf(users);
    const maxAccounts = limitOf(accounts);
    const wrong: CompanyErrors = {};
    if (name.trim() === '') wrong.name = 'Enter a name for the workspace.';
    if (!maxUsers.ok) wrong.max_users = 'Enter a whole number, or leave it empty.';
    if (!maxAccounts.ok) wrong.max_channel_accounts = 'Enter a whole number, or leave it empty.';
    if (Object.keys(wrong).length > 0 || !maxUsers.ok || !maxAccounts.ok) {
      refuse(wrong);
      return;
    }
    setErrors({});
    const body = {
      name: name.trim(),
      max_users: maxUsers.value,
      max_channel_accounts: maxAccounts.value,
    };
    void w.run(
      async () => {
        try {
          return await platformApi.createWorkspace(body);
        } finally {
          // Also with no answer: the list is where the operator checks whether it was created.
          void qc.invalidateQueries({ queryKey: WORKSPACES_KEY });
        }
      },
      'The server did not answer. The workspace may have been created: check the Workspaces list before you try again.',
      (r) => {
        if (r.ok) {
          onCreated({ id: (r.body as { id: string }).id, name: body.name });
          return undefined;
        }
        const fields = serverErrors(r, WORKSPACE_ERROR_FIELDS);
        if (Object.keys(fields).length > 0) {
          refuse(fields);
          return undefined;
        }
        return commonRefusal(r, 'The workspace could not be created. Try again.');
      },
    );
  };

  return (
    <SaveForm
      title="Workspace"
      error={w.error}
      invalid={invalid}
      onSubmit={save}
      footer={
        <Button type="submit" variant="primary" busy={w.busy}>
          Create workspace
        </Button>
      }
    >
      <FieldGroup title="Name" note="One workspace per client. Its companies come next.">
        <Field
          label="Workspace name"
          required
          error={errors.name}
          hint="The client sees it at the top of the menu."
          className="sm:col-span-2"
        >
          <Input value={name} onChange={setName} maxLength={200} autoComplete="off" autoFocus />
        </Field>
      </FieldGroup>
      <FieldGroup title="Limits" note="Optional. Empty means no limit.">
        <Field label="Maximum users" error={errors.max_users}>
          <Input
            value={users}
            onChange={setUsers}
            inputMode="numeric"
            maxLength={6}
            autoComplete="off"
            className="num"
          />
        </Field>
        <Field label="Maximum channel accounts" error={errors.max_channel_accounts}>
          <Input
            value={accounts}
            onChange={setAccounts}
            inputMode="numeric"
            maxLength={6}
            autoComplete="off"
            className="num"
          />
        </Field>
      </FieldGroup>
    </SaveForm>
  );
}

/* ---------- 2. its companies ---------- */

function CompaniesStep({
  onSaving,
  workspaceId,
  added,
  total,
  hasAdmin,
  draft,
  setDraft,
  onAdded,
  recount,
  onNext,
}: {
  onSaving: (busy: boolean) => void;
  workspaceId: string;
  added: AddedCompany[];
  /** Every company the workspace has, those added here included. */
  total: number;
  hasAdmin: boolean;
  draft: CompanyDraft;
  setDraft: (next: CompanyDraft) => void;
  onAdded: (c: AddedCompany) => void;
  recount: () => void;
  onNext: () => void;
}) {
  // After a company is saved, the next step comes first and another form only when asked for.
  const [adding, setAdding] = useState(added.length === 0);
  const [errors, setErrors] = useState<CompanyErrors>({});
  const [invalid, setInvalid] = useState(0);
  const w = useWrite<{ id: string }>(onSaving);
  const set = (patch: Partial<CompanyDraft>) => {
    // What is being saved stays as it is: a success empties the form.
    if (!w.busy) setDraft({ ...draft, ...patch });
  };

  const save = () => {
    const r = companyBody(draft);
    if (!r.ok) {
      setErrors(r.errors);
      setInvalid((n) => n + 1);
      return;
    }
    setErrors({});
    const { body } = r;
    void w.run(
      () => thenCount(platformApi.createCompany(workspaceId, body), recount),
      hasAdmin
        ? 'The server did not answer. The company may have been saved, and adding it again would make a second one. Ask the client’s admin whether they see it in Settings, Companies.'
        : 'The server did not answer. The company may have been saved, and adding it again would make a second one. Invite the first admin next: they can see in Settings, Companies whether it is there.',
      (reply) => {
        if (reply.ok) {
          onAdded({
            id: (reply.body as { id: string }).id,
            name: body.trading_name,
            colour: draft.colour,
          });
          setAdding(false);
          return undefined;
        }
        const fields = serverErrors(reply, COMPANY_ERROR_FIELDS);
        if (Object.keys(fields).length > 0) {
          setErrors(fields);
          setInvalid((n) => n + 1);
          return undefined;
        }
        if (reply.status === 409) return 'This workspace is archived, so no company can be added.';
        return commonRefusal(reply, 'The company could not be saved. Try again.');
      },
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {added.length > 0 && (
        <Card title="Added now">
          <ul aria-label="Companies added now">
            {added.map((c) => (
              <li
                key={c.id}
                className="flex h-12 items-center gap-2.5 border-b border-divider px-5 text-13 last:border-0"
              >
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: c.colour }}
                />
                <span className="truncate font-medium">{c.name}</span>
                <span className="ml-auto flex items-center gap-1.5 text-success">
                  <CircleCheck className="size-4" aria-hidden /> Saved
                </span>
              </li>
            ))}
          </ul>
          {!adding && (
            <div className="flex flex-wrap items-center justify-end gap-2 rounded-b-card border-t border-divider bg-rail px-5 py-3">
              <Button
                icon={<Plus />}
                onClick={() => {
                  setAdding(true);
                }}
              >
                Add another company
              </Button>
              <Button
                variant="primary"
                {...(hasAdmin ? {} : { icon: <ArrowRight /> })}
                onClick={onNext}
                autoFocus
              >
                {hasAdmin ? 'Back to workspaces' : 'Invite the first admin'}
              </Button>
            </div>
          )}
        </Card>
      )}
      {adding && (
        <SaveForm
          title={added.length > 0 ? 'Add another company' : 'Add a company'}
          error={w.error}
          invalid={invalid}
          onSubmit={save}
          footer={
            <>
              {added.length > 0 ? (
                <Button
                  disabled={w.busy}
                  onClick={() => {
                    setAdding(false);
                    setErrors({});
                    w.setError(undefined);
                  }}
                >
                  Cancel
                </Button>
              ) : (
                <Button disabled={w.busy} onClick={onNext}>
                  {hasAdmin ? 'Cancel' : total === 0 ? 'Do this later' : 'Skip to the first admin'}
                </Button>
              )}
              <Button type="submit" variant="primary" busy={w.busy}>
                Add company
              </Button>
            </>
          }
        >
          {total > 0 && added.length === 0 && (
            <p className="mb-5 text-13 text-ink-muted">
              This workspace already has {counted(total, 'company', 'companies')}. The console does
              not show which, so add only one that is missing.
            </p>
          )}
          <div>
            <CompanyFields draft={draft} set={set} errors={errors}>
              <CompanyExtras draft={draft} set={set} first={total === 0} />
            </CompanyFields>
          </div>
        </SaveForm>
      )}
    </div>
  );
}

/** The fields only a new company has here: its VAT quarters and its roles (TEN-2). */
function CompanyExtras({
  draft,
  set,
  first,
}: {
  draft: CompanyDraft;
  set: (patch: Partial<CompanyDraft>) => void;
  /** The workspace's first company: both roles unless someone says otherwise. */
  first: boolean;
}) {
  return (
    <>
      <FieldGroup title="VAT" note="From the VAT registration certificate.">
        <Field label="VAT quarters" className="sm:col-span-2">
          <Select
            options={Object.entries(VAT_PERIOD).map(([value, label]) => ({ value, label }))}
            value={draft.vatPeriod}
            onChange={(v) => {
              if (v) set({ vatPeriod: v as VatPeriod });
            }}
          />
        </Field>
      </FieldGroup>
      <FieldGroup
        title="Roles"
        note={first ? 'The first company has both.' : 'Usually one company of the group has each.'}
      >
        <div className="flex flex-col gap-3 sm:col-span-2">
          <Role
            label="Purchasing company"
            note="Buys the stock and books its bills."
            checked={draft.purchasing ?? first}
            onChange={(v) => {
              set({ purchasing: v });
            }}
          />
          <Role
            label="Fulfilment provider"
            note="Packs and ships the orders."
            checked={draft.fulfilment ?? first}
            onChange={(v) => {
              set({ fulfilment: v });
            }}
          />
        </div>
      </FieldGroup>
    </>
  );
}

function Role({
  label,
  note,
  checked,
  onChange,
}: {
  label: string;
  note: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2.5 text-13">
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0"
        checked={checked}
        onChange={(e) => {
          onChange(e.target.checked);
        }}
      />
      <span>
        <span className="block font-medium">{label}</span>
        <span className="block text-xs text-ink-muted">{note}</span>
      </span>
    </label>
  );
}

/* ---------- 3. its first admin ---------- */

function AdminStep({
  onSaving,
  hasAdmin,
  workspaceId,
  invited,
  onInvited,
  openInvites,
  onTakenBack,
  recount,
  onDone,
}: {
  onSaving: (busy: boolean) => void;
  hasAdmin: boolean;
  workspaceId: string;
  invited: string | undefined;
  onInvited: (email: string) => void;
  openInvites: number;
  onTakenBack: () => void;
  recount: () => void;
  onDone: () => void;
}) {
  const [email, setEmail] = useState('');
  const [again, setAgain] = useState(false);
  const [fieldError, setFieldError] = useState<string>();
  const [invalid, setInvalid] = useState(0);
  const [taken, setTaken] = useState(false);
  const w = useWrite<{ id: string }>(onSaving);
  const back = useWrite<{ ended: number }>(onSaving);
  const [asking, setAsking] = useState(false);

  const takeBack = () => {
    void back.run(
      () => thenCount(platformApi.revokeInvites(workspaceId), recount),
      'The server did not answer. The invites may have ended: check the number of open invites before you try again.',
      (r) => {
        if (r.ok) {
          setAgain(false);
          onTakenBack();
          return undefined;
        }
        if (r.status === 409) {
          // Somebody accepted first, so there is an admin and nothing was ended.
          setTaken(true);
          return undefined;
        }
        return commonRefusal(r, 'The invites could not be taken back. Try again.');
      },
    );
  };
  const askTakeBack = (
    <>
      <Button
        disabled={back.busy || w.busy}
        onClick={() => {
          setAsking(true);
        }}
      >
        Take back open invites
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Take back ${counted(openInvites, 'invite', 'invites')}?`}
        description="The links in the emails stop working at once. You can invite the right person afterwards."
        confirmLabel={`Take back ${counted(openInvites, 'invite', 'invites')}`}
        destructive
        onConfirm={takeBack}
      />
    </>
  );
  const takeBackError = back.error && (
    <p role="alert" className="px-5 pb-3 text-13 text-danger">
      {back.error}
    </p>
  );

  if (taken || hasAdmin) {
    return (
      <Card title="First admin">
        <EmptyState
          title="This workspace has its admin"
          body="Its admins invite everyone else, from Users in their own workspace."
          action={{ label: 'Back to workspaces', onClick: onDone }}
        />
      </Card>
    );
  }

  if (invited !== undefined && !again) {
    return (
      <Card title="First admin">
        <div role="status" className="flex items-start gap-2.5 px-5 py-5 text-13">
          <CircleCheck className="mt-px size-4 shrink-0 text-success" aria-hidden />
          <div className="min-w-0">
            <p className="font-medium break-words">The invite is on its way to {invited}</p>
            <p className="mt-1 text-ink-muted">
              The link works for 72 hours. They choose a password and set up two-step sign-in, and
              the workspace is theirs.
            </p>
          </div>
        </div>
        {takeBackError}
        <div className="flex flex-wrap justify-end gap-2 rounded-b-card border-t border-divider bg-rail px-5 py-3">
          {openInvites > 0 && askTakeBack}
          <Button
            onClick={() => {
              setAgain(true);
            }}
          >
            Send another invite
          </Button>
          <Button variant="primary" onClick={onDone} autoFocus>
            Back to workspaces
          </Button>
        </div>
      </Card>
    );
  }

  const wrong = (message: string) => {
    setFieldError(message);
    setInvalid((n) => n + 1);
  };
  const send = () => {
    const to = email.trim();
    if (!looksLikeEmail(to)) {
      wrong('Enter an email address, for example name@company.co.uk.');
      return;
    }
    setFieldError(undefined);
    void w.run(
      () => thenCount(platformApi.inviteFirstAdmin(workspaceId, to), recount),
      'The server did not answer. The invite may have been sent: ask them to check their email before you try again.',
      (r) => {
        if (r.ok) {
          setEmail('');
          setAgain(false);
          onInvited(to);
          return undefined;
        }
        if (r.status === 400) {
          wrong('Check this email address.');
          return undefined;
        }
        if (r.status === 409) {
          // The server explains only the archived case; the other is an admin who has joined.
          if ((r.body as ApiProblem | undefined)?.detail)
            return 'This workspace is archived, so nobody can be invited.';
          setTaken(true);
          return undefined;
        }
        return commonRefusal(r, 'The invite could not be sent. Try again.');
      },
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {openInvites > 0 && (
        <Card title="Open invites">
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-13">
            <p>
              {counted(openInvites, 'invite is', 'invites are')} open. Whoever opens the link first
              becomes the admin.
            </p>
            {askTakeBack}
          </div>
          {takeBackError}
        </Card>
      )}
      <SaveForm
        title="First admin"
        error={w.error}
        invalid={invalid}
        onSubmit={send}
        footer={
          <>
            <Button disabled={w.busy} onClick={onDone}>
              Do this later
            </Button>
            <Button type="submit" variant="primary" busy={w.busy}>
              Send invite
            </Button>
          </>
        }
      >
        <FieldGroup title="Who runs it" note="One person, one sign-in. Never a shared mailbox.">
          <Field
            label="Email"
            required
            error={fieldError}
            hint="Check it twice: this person controls the workspace."
            className="sm:col-span-2"
          >
            <Input
              type="email"
              value={email}
              onChange={setEmail}
              maxLength={254}
              autoComplete="off"
              autoFocus
            />
          </Field>
        </FieldGroup>
      </SaveForm>
    </div>
  );
}
