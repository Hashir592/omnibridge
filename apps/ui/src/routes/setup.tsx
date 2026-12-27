import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleAlert, CircleCheck, Clock3 } from 'lucide-react';
import { useState } from 'react';
import { AppStateProvider, useAppState } from '../app/session.tsx';
import logo from '../assets/logo.webp';
import { setupApi, setupQuery, type Step } from '../auth/onboarding.ts';
import { Card } from '../components/Card.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Button, buttonClass } from '../kit/Button.tsx';
import { ErrorState } from '../kit/states.tsx';
import { SignOutLink } from './auth/parts.tsx';
import { AddCompany } from './settings/add-company.tsx';

const steps = {
  mfa: {
    title: 'Two-step sign in',
    note: 'Use an authenticator app to confirm each sign-in.',
    action: 'Set up authenticator',
    to: '/sign-in/set-up-mfa',
  },
  companies: {
    title: 'Companies',
    note: 'Add the business that sells or ships your products.',
    action: 'Add company',
  },
  channels: {
    title: 'Sales channels',
    note: 'Connect your selling accounts to bring orders into this workspace.',
    action: 'Connect a channel',
    to: '/connections',
  },
  carriers: {
    title: 'Carriers',
    note: 'Connect a carrier to buy and print shipping labels.',
    action: 'Connect a carrier',
    to: '/connections',
  },
  users: {
    title: 'Your team',
    note: 'Invite the people you work with and choose what they can see.',
    action: 'Invite users',
    to: '/users',
  },
} as const satisfies Record<Step, { title: string; note: string; action: string; to?: string }>;

// A separate first-run page, like the workspace picker, with the normal session and admin gate.
export function SetupPage() {
  return (
    <AppStateProvider>
      <TabGate tab="admin">
        <Wizard />
      </TabGate>
    </AppStateProvider>
  );
}

function Wizard() {
  const { session } = useAppState();
  const qc = useQueryClient();
  const setup = useQuery(setupQuery);
  const [adding, setAdding] = useState(false);
  const change = useMutation({
    mutationFn: ({ step, skipped }: { step: Step; skipped: boolean }) =>
      setupApi.skip(step, skipped),
    onMutate: async () => qc.cancelQueries({ queryKey: setupQuery.queryKey }),
    onSuccess: (data) => qc.setQueryData(setupQuery.queryKey, data),
    onError: () => void setup.refetch(),
  });
  const data = setup.data;
  const next = data?.steps.find((item) => item.state === 'todo')?.step;
  return (
    <div className="min-h-dvh bg-surface">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-[840px] items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <img src={logo} alt="OmniBridge" width={109} height={32} />
          <SignOutLink />
        </div>
      </header>
      <main className="mx-auto max-w-[840px] px-4 pt-7 pb-12 sm:px-6 sm:pt-10">
        <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">
          Set up your workspace
        </h1>
        <p className="mt-1 text-13 text-ink-muted [overflow-wrap:anywhere]">{session?.workspace}</p>
        <Card className="mt-5">
          {setup.isError ? (
            <ErrorState
              title="Set-up steps could not load"
              body="Check your connection and try again."
              action={{ label: 'Try again', onClick: () => void setup.refetch() }}
            />
          ) : !data ? (
            <LoadingRows rows={5} />
          ) : (
            <>
              <ol aria-label="Set-up steps" className="divide-y divide-divider">
                {data.steps.map(({ step, state }, index) => {
                  const item = steps[step];
                  const primary = next === step ? 'primary' : 'secondary';
                  const done = state === 'done';
                  const skipped = state === 'skipped';
                  return (
                    <li
                      key={step}
                      className="flex items-start gap-3 px-4 py-4 sm:gap-4 sm:px-5 sm:py-5"
                    >
                      <span
                        aria-hidden
                        className="num grid size-7 shrink-0 place-items-center rounded-full bg-rail text-13 font-semibold text-ink-muted"
                      >
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h2 className="text-sm font-semibold">{item.title}</h2>
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                            {done ? (
                              <CircleCheck aria-hidden className="size-4 text-success" />
                            ) : skipped ? (
                              <Clock3 aria-hidden className="size-4" />
                            ) : null}
                            {done ? 'Done' : skipped ? 'Skipped' : 'To do'}
                          </span>
                        </div>
                        <p className="mt-1 text-13 text-ink-muted">{item.note}</p>
                        {!done && (
                          <div className="mt-3 flex flex-wrap items-center gap-1.5">
                            {'to' in item ? (
                              <Link to={item.to} className={buttonClass(primary)}>
                                {item.action}
                              </Link>
                            ) : (
                              <Button
                                variant={primary}
                                onClick={() => {
                                  setAdding(true);
                                }}
                              >
                                {item.action}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              disabled={change.isPending || setup.isFetching}
                              busy={change.isPending && change.variables.step === step}
                              onClick={() => {
                                change.mutate({ step, skipped: !skipped });
                              }}
                            >
                              {skipped ? 'Resume' : 'Skip for now'}
                            </Button>
                          </div>
                        )}
                        {change.isError && change.variables.step === step && (
                          <p role="alert" className="mt-2 flex gap-2 text-13 text-danger">
                            <CircleAlert aria-hidden className="size-4" />
                            Could not update this step. Try again.
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </Card>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
          <p className="text-13 text-ink-muted" role="status">
            {data?.finished
              ? 'No steps left to do.'
              : 'You can come back to these steps from Settings.'}
          </p>
          <Link to="/" className={buttonClass(data?.finished ? 'primary' : 'secondary')}>
            Go to Home
          </Link>
        </div>
        {adding && (
          <AddCompany
            onClose={() => {
              setAdding(false);
            }}
          />
        )}
      </main>
    </div>
  );
}
