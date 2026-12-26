import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import type { ApiProblem } from '../../auth/api.ts';
import type { SignInResult } from '../../auth/shapes.ts';
import { signupApi, useSignupOpen, type SignupInfo } from '../../auth/onboarding.ts';
import { Button } from '../../kit/Button.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { AuthFrame, authLink, Notice } from './layout.tsx';
import { passwordLocallyValid, PasswordRules, personalParts } from './parts.tsx';

const signIn = (
  <Link className={authLink} to="/sign-in">
    Sign in
  </Link>
);

function Closed() {
  return (
    <AuthFrame
      title="Request access"
      intro="OmniBridge is open by request. Email us to ask for an account."
      below={signIn}
    >
      <a className={authLink} href="mailto:support@omnibridge.co.uk">
        support@omnibridge.co.uk
      </a>
    </AuthFrame>
  );
}

function Checking({ failed, retry }: { failed: boolean; retry: () => void }) {
  return (
    <AuthFrame title="Create an account" below={signIn}>
      {failed ? (
        <Notice tone="danger" title="Could not check sign-up.">
          <button className={authLink} onClick={retry}>
            Try again
          </button>
        </Notice>
      ) : (
        <LoadingRows rows={2} />
      )}
    </AuthFrame>
  );
}

export function SignupPage() {
  const open = useSignupOpen();
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'invalid' | 'error'>('idle');
  if (open.isPending || open.isError)
    return <Checking failed={open.isError} retry={() => void open.refetch()} />;
  if (!open.data) return <Closed />;
  if (state === 'sent')
    return (
      <AuthFrame
        title="Check your email"
        intro="If this address can be used, a link is on its way"
        below={signIn}
      >
        <p className="text-13 text-ink-muted">
          Use the link within 24 hours. Check your junk folder if you cannot find it.
        </p>
      </AuthFrame>
    );
  const send = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (state === 'sending') return;
    if (email.trim().length < 3) {
      setState('invalid');
      return;
    }
    setState('sending');
    try {
      const r = await signupApi.start(email.trim());
      if (r.status === 404) qc.setQueryData(['signup-open'], false);
      setState(
        r.status === 202 ? 'sent' : r.status === 422 || r.status === 400 ? 'invalid' : 'error',
      );
    } catch {
      setState('error');
    }
  };
  return (
    <AuthFrame
      title="Create an account"
      intro="Enter your email to get a link to set up a workspace."
      below={<>Already have an account? {signIn}</>}
    >
      <form className="flex flex-col gap-4" noValidate onSubmit={(e) => void send(e)}>
        <Field
          label="Email"
          error={state === 'invalid' ? 'Enter a valid email address.' : undefined}
        >
          <Input
            type="email"
            name="email"
            autoComplete="email"
            autoFocus
            maxLength={254}
            value={email}
            onChange={setEmail}
            disabled={state === 'sending'}
          />
        </Field>
        {state === 'error' && <Notice tone="danger" title="Could not request a link. Try again." />}
        <Button type="submit" variant="primary" size="lg" busy={state === 'sending'}>
          Send link
        </Button>
      </form>
    </AuthFrame>
  );
}

function Expired() {
  return (
    <AuthFrame
      title="This link no longer works"
      intro="Sign-up links work once, for 24 hours."
      below={signIn}
    >
      <Link to="/signup" className={authLink}>
        Ask for a new link
      </Link>
    </AuthFrame>
  );
}

export function SignupLinkPage() {
  const { token } = useParams({ from: '/signup/$token' });
  const info = useQuery({
    queryKey: ['signup-link', token],
    queryFn: () => signupApi.info(token),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  if (info.data === null) return <Expired />;
  if (!info.data || info.isError)
    return <Checking failed={info.isError} retry={() => void info.refetch()} />;
  return <WorkspaceForm key={token} token={token} info={info.data} />;
}

function WorkspaceForm({ token, info }: { token: string; info: SignupInfo }) {
  const navigate = useNavigate();
  const [workspace, setWorkspace] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<{
    workspace?: string;
    name?: string;
    password?: string;
    confirm?: string;
  }>({});
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const [failure, setFailure] = useState<string>();
  if (gone) return <Expired />;
  const personal = personalParts(name, info.email);
  const existing = info.existingUser;
  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: typeof errors = {};
    if (!workspace.trim()) next.workspace = 'Enter a workspace name';
    if (existing) {
      if (!password) next.password = 'Enter your OmniBridge password';
    } else {
      if (!name.trim()) next.name = 'Enter your full name';
      if (!passwordLocallyValid(password, personal))
        next.password = 'Your password does not meet the rules below';
      if (confirm !== password) next.confirm = 'The passwords do not match';
    }
    setErrors(next);
    setFailure(undefined);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const r = await signupApi.complete({
        token,
        workspaceName: workspace.trim(),
        password,
        ...(existing ? {} : { name: name.trim() }),
      });
      if (r.ok) {
        await navigate({
          to:
            (r.body as SignInResult).next === 'mfa_code' ? '/sign-in/code' : '/sign-in/set-up-mfa',
          replace: true,
        });
      } else if (r.status === 401) {
        setPassword('');
        setErrors({ password: 'That is not the password for this email' });
      } else if (r.status === 404) setGone(true);
      else if (r.status === 429) {
        const minutes = Math.ceil((r.retryAfter ?? 900) / 60);
        setFailure(
          `Too many attempts. Try again in ${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}.`,
        );
      } else if (r.status === 422) {
        const reason = (r.body as ApiProblem | undefined)?.errors?.[0];
        if (reason?.message === 'breached')
          setFailure(
            'This password appears in a list of leaked passwords. Choose a different one.',
          );
        else if (reason?.path === 'workspaceName')
          setErrors({ workspace: 'Check your workspace name.' });
        else if (reason?.path === 'name') setErrors({ name: 'Check your full name.' });
        else setErrors({ password: 'Choose a different password that meets all the rules.' });
      } else setFailure('Could not create your workspace. Try again.');
    } catch {
      setFailure('The server did not answer. Check whether you can sign in before trying again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthFrame
      title="Create your workspace"
      intro={
        <>
          <span className="font-medium text-ink [overflow-wrap:anywhere]">{info.email}</span>
          <br />
          {existing
            ? 'Confirm your existing sign-in to add a workspace.'
            : 'Set up your sign-in, then connect your authenticator app.'}
        </>
      }
    >
      <form className="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
        <Field
          label="Workspace name"
          error={errors.workspace}
          hint="Use a name your team will recognise."
        >
          <Input
            autoFocus
            autoComplete="organization"
            maxLength={200}
            value={workspace}
            onChange={setWorkspace}
          />
        </Field>
        {existing ? (
          <>
            <Field label="Your OmniBridge password" error={errors.password}>
              <Input
                type="password"
                name="current-password"
                autoComplete="current-password"
                value={password}
                onChange={setPassword}
              />
            </Field>
            <Link to="/forgot-password" className={`-mt-1 self-end text-13 ${authLink}`}>
              Forgot your password?
            </Link>
          </>
        ) : (
          <>
            <Field label="Full name" error={errors.name}>
              <Input autoComplete="name" maxLength={200} value={name} onChange={setName} />
            </Field>
            <Field label="Password" error={errors.password}>
              <Input
                type="password"
                name="new-password"
                autoComplete="new-password"
                value={password}
                onChange={setPassword}
              />
            </Field>
            <PasswordRules password={password} personal={personal} />
            <Field label="Confirm password" error={errors.confirm}>
              <Input
                type="password"
                name="confirm-password"
                autoComplete="new-password"
                value={confirm}
                onChange={setConfirm}
              />
            </Field>
          </>
        )}
        {failure && <Notice tone="danger" title={failure} />}
        <Button type="submit" variant="primary" size="lg" busy={busy}>
          Create workspace
        </Button>
      </form>
    </AuthFrame>
  );
}
