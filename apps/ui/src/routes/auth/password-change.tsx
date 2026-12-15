import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { readSession } from '../../app/session.tsx';
import { authApi, type ApiProblem } from '../../auth/api.ts';
import type { SessionInfo } from '../../auth/shapes.ts';
import { Button, buttonClass } from '../../kit/Button.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { cn } from '../../lib/cn.ts';
import { AuthFrame, Notice, authLink } from './layout.tsx';
import { PasswordRules, SignOutLink, passwordLocallyValid, personalParts } from './parts.tsx';

interface Errors {
  current?: string;
  password?: string;
  confirm?: string;
}

/** The server's refusal of each USR-3 rule, in words. */
const RULE: Record<string, string> = {
  length: 'Use at least 12 characters',
  personal: 'Leave out your name and the first part of your email',
  breached: 'This password is in a list of leaked passwords. Choose a different one',
  history: 'You used this password before. Choose a new one',
  min_age: 'You changed your password less than a day ago. Try again tomorrow',
};

/** The field errors in a 422, or undefined when it names none. */
export function refusal(body: ApiProblem | undefined): Errors | undefined {
  const out: Errors = {};
  for (const e of body?.errors ?? []) {
    if (e.path === 'currentPassword') out.current = 'This is not your current password';
    else if (e.path === 'password')
      out.password ??= RULE[e.message] ?? 'Your password does not meet the rules below';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Change password (USR-3): from the account menu, or when sign-in answers `next: password_change`
 * because the password is over 365 days old (that session can do nothing else). The server ends
 * every session on success, this one too, so the next step is to sign in again.
 */
export function PasswordChangePage() {
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<'locked' | 'signed_out' | 'error'>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const auth = useQuery({ queryKey: ['auth-session', 'password-change'], queryFn: readSession });
  const info = auth.data?.ok ? (auth.data.body as SessionInfo) : undefined;
  const personal = info ? personalParts(info.user.name, info.user.email) : [];
  const expired = info?.next === 'password_change';

  if (done) {
    return (
      <AuthFrame title="Password changed">
        <p className="text-13 text-ink-muted">
          You were signed out on every device. Sign in with your new password and the code from your
          authenticator app.
        </p>
        <Link to="/sign-in" className={cn(buttonClass('primary', 'lg'), 'mt-5 w-full')}>
          Go to sign in
        </Link>
      </AuthFrame>
    );
  }

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const next: Errors = {
      ...(current === '' ? { current: 'Enter your current password' } : {}),
      ...(passwordLocallyValid(password, personal)
        ? password === current
          ? { password: 'Choose a password you have not used before' }
          : {}
        : { password: 'Your password does not meet the rules below' }),
      ...(confirm === password ? {} : { confirm: 'The passwords do not match' }),
    };
    setErrors(next);
    setFailure(undefined);
    if (next.current || next.password || next.confirm) return;
    setBusy(true);
    try {
      const r = await authApi.changePassword(current, password);
      const fields = r.status === 422 ? refusal(r.body) : undefined;
      if (r.ok) setDone(true);
      else if (fields) setErrors(fields);
      else setFailure(r.status === 429 ? 'locked' : r.status === 401 ? 'signed_out' : 'error');
    } catch {
      setFailure('error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame
      title="Choose a new password"
      intro={
        info && (
          <>
            {expired ? 'Your password for ' : 'For '}
            <span className="font-medium text-ink">{info.user.email}</span>
            {expired && ' is over a year old. Change it to carry on.'}
          </>
        )
      }
      below={
        expired ? (
          <SignOutLink />
        ) : (
          <Link to="/" className={authLink}>
            Back to OmniBridge
          </Link>
        )
      }
    >
      <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Notice
          tone="info"
          title="Passwords expire after 365 days. Changing yours signs you out on every device."
        />
        <Field label="Current password" error={errors.current}>
          <Input
            type="password"
            name="current-password"
            autoComplete="current-password"
            autoFocus
            value={current}
            onChange={setCurrent}
          />
        </Field>
        <Field label="New password" error={errors.password}>
          <Input
            type="password"
            name="new-password"
            autoComplete="new-password"
            value={password}
            onChange={setPassword}
          />
        </Field>
        <PasswordRules password={password} personal={personal} />
        <Field label="Confirm new password" error={errors.confirm}>
          <Input
            type="password"
            name="confirm-password"
            autoComplete="new-password"
            value={confirm}
            onChange={setConfirm}
          />
        </Field>
        {failure === 'locked' && (
          <Notice
            tone="danger"
            title="Too many wrong passwords. Wait 15 minutes, then try again."
          />
        )}
        {failure === 'signed_out' && (
          <Notice tone="danger" title="Your session ended. Sign in again, then change it." />
        )}
        {failure === 'error' && (
          <Notice tone="danger" title="Your password was not changed. Try again in a moment." />
        )}
        <Button type="submit" variant="primary" size="lg" className="w-full" busy={busy}>
          Change password
        </Button>
      </form>
    </AuthFrame>
  );
}
