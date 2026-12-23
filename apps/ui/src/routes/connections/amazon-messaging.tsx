/**
 * The set-up of an Amazon account's buyer messages (CS-6, T-0329): one line on its card, and a
 * dialog with the two steps the seller takes in Seller Central. Admins only, like the page.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, Clock, MessagesSquare, Send } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import {
  amazonMessagesApi,
  ConsoleError,
  type AmazonMessaging,
  type ApiReply,
  type Connection,
} from '../../auth/api.ts';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { formatDateTime } from '../../lib/format.ts';
import { useNow } from '../../lib/useNow.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { CopyValue } from './parts.tsx';

export const TEST_POLL_MS = 5_000;
const TEST_POLL_FOR = 5 * 60_000;

/** A test that is still on its way is looked for every 5 seconds, for at most 5 minutes. */
export const testRunning = (m: AmazonMessaging | undefined, now = Date.now()): boolean =>
  m?.test?.state === 'sending' && Math.abs(now - Date.parse(m.test.sent_at)) < TEST_POLL_FOR;

const keyOf = (id: string) => ['connection', id, 'amazon-messages'];

function useMessaging(id: string, enabled: boolean) {
  return useQuery({
    queryKey: keyOf(id),
    queryFn: () => amazonMessagesApi.setup(id),
    enabled,
    retry: (n, e) => !(e instanceof ConsoleError && e.status === 404) && n < 2,
    refetchInterval: (q) => (testRunning(q.state.data) ? TEST_POLL_MS : false),
  });
}

const refusal = (status: number | undefined, what: string): string =>
  status === 404
    ? 'This account is no longer here, or belongs to a company you cannot see.'
    : status === 403
      ? 'Only an admin can do this.'
      : `${what} Try again.`;

/** The line on the account's card. Nothing shows for a disconnected account. */
export function BuyerMessages({ c }: { c: Pick<Connection, 'id' | 'display_name' | 'status'> }) {
  const on = c.status !== 'disconnected';
  const q = useMessaging(c.id, on);
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const m = q.data;
  // 404: this account has no buyer messages to set up.
  if (!on || (!m && !(q.isError && !(q.error instanceof ConsoleError && q.error.status === 404))))
    return null;

  const start = async () => {
    setBusy(true);
    setError(undefined);
    const r = await amazonMessagesApi.start(c.id).catch(() => undefined);
    setBusy(false);
    if (r?.ok) {
      qc.setQueryData(keyOf(c.id), r.body);
      setOpen(true);
    } else setError(refusal(r?.status, 'The address could not be made.'));
  };

  return (
    <section aria-label="Buyer messages" className="border-t border-divider px-5 py-3">
      <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="flex items-center gap-2 text-13 font-medium">
          <MessagesSquare className="size-4 text-ink-muted" aria-hidden /> Buyer messages
        </h3>
        <span className="ml-auto flex flex-wrap items-center gap-3">
          {!m ? (
            <>
              <span className="text-13 text-ink-muted">Could not load</span>
              <Button size="sm" onClick={() => void q.refetch()}>
                Try again
              </Button>
            </>
          ) : m.state === 'off' ? (
            <Button size="sm" busy={busy} onClick={() => void start()}>
              Set up buyer messages
            </Button>
          ) : (
            <>
              <State m={m} />
              <Button
                size="sm"
                onClick={() => {
                  setOpen(true);
                }}
              >
                View set-up
              </Button>
            </>
          )}
        </span>
      </div>
      {error !== undefined && (
        <div className="pt-1.5">
          <InlineError>{error}</InlineError>
        </div>
      )}
      {open && m && m.state !== 'off' && (
        <SetupDialog
          id={c.id}
          name={c.display_name}
          m={m}
          onClose={() => {
            setOpen(false);
          }}
          onReadAgain={() => void q.refetch()}
        />
      )}
    </section>
  );
}

function State({ m }: { m: AmazonMessaging }) {
  return m.state === 'working' ? (
    <StatusLabel tone="success">Working</StatusLabel>
  ) : (
    <StatusLabel tone="neutral" icon={Clock}>
      Waiting for Amazon
    </StatusLabel>
  );
}

export function SetupDialog({
  id,
  name,
  m,
  onClose,
  onReadAgain,
}: {
  id: string;
  name: string;
  m: AmazonMessaging;
  onClose: () => void;
  onReadAgain: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      size="lg"
      title="Buyer messages"
      description={`${name}. Two steps in Seller Central bring its buyer messages into OmniBridge.`}
      footer={
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div role="status" className="border-y border-divider py-3">
        {m.state === 'working' ? (
          <p className="flex items-start gap-2">
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
            <span>
              <span className="font-medium">Working.</span> Buyer messages come in.
              {m.last_received_at !== null && (
                <span className="num text-ink-muted">
                  {' '}
                  Last one from Amazon: {formatDateTime(m.last_received_at)}.
                </span>
              )}
            </span>
          </p>
        ) : (
          <p className="flex items-start gap-2">
            <Clock className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
            <span>
              <span className="font-medium">Waiting for Amazon.</span> Nothing has come from Amazon
              yet. This changes to Working with the first buyer message.
            </span>
          </p>
        )}
      </div>
      <ol className="flex flex-col gap-5 pt-5">
        <Step n={1} title="Send buyer messages to OmniBridge">
          <p>
            In Seller Central, open <Path>Settings</Path>, <Path>Notification preferences</Path>,{' '}
            <Path>Messaging</Path>. Add this address under <Path>Buyer Messages</Path>.
          </p>
          <CopyValue label="Address for buyer messages" value={m.inbound_address ?? ''} />
          <p className="text-ink-muted">
            Keep your own email address there too: OmniBridge deletes the text after 30 days.
          </p>
        </Step>
        <Step n={2} title="Let OmniBridge send your replies">
          <p>
            In Seller Central, open the <Path>Messaging Permissions</Path> page and add this address
            as an approved sender.
          </p>
          <CopyValue label="Approved sender" value={m.approved_sender} />
        </Step>
      </ol>
      <TestAddress id={id} m={m} onReadAgain={onReadAgain} />
    </Dialog>
  );
}

const Path = ({ children }: { children: ReactNode }) => (
  <span className="font-medium text-ink">{children}</span>
);

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[24px_minmax(0,1fr)] gap-3">
      <span
        aria-hidden
        className="num grid size-6 place-items-center rounded-full bg-side text-xs font-medium text-white"
      >
        {n}
      </span>
      <div className="flex flex-col gap-2.5">
        <h3 className="text-sm leading-6 font-semibold">{title}</h3>
        {children}
      </div>
    </li>
  );
}

function TestAddress({
  id,
  m,
  onReadAgain,
}: {
  id: string;
  m: AmazonMessaging;
  onReadAgain: () => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Its own clock: once the reads stop, nothing else would show that the 5 minutes are over.
  const running = testRunning(m, useNow(TEST_POLL_MS));
  const send = async () => {
    setBusy(true);
    setError(undefined);
    const r: ApiReply<AmazonMessaging> | undefined = await amazonMessagesApi
      .test(id)
      .catch(() => undefined);
    setBusy(false);
    if (r?.ok) {
      qc.setQueryData(keyOf(id), r.body);
      return;
    }
    // The set-up is not what this dialog shows any more: read it again.
    if (r?.status === 409) onReadAgain();
    setError(
      r?.status === 409
        ? 'The test was not sent, because the set-up has changed. Look at it again.'
        : refusal(r?.status, 'The test could not be sent.'),
    );
  };
  return (
    <section aria-label="Test the address" className="mt-5 border-t border-divider pt-4">
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="text-sm font-semibold">Test the address</h3>
          <p className="mt-1 text-ink-muted">
            A test shows only that the address works. It cannot show that Seller Central has it: the
            first buyer message does that.
          </p>
        </div>
        <Button icon={<Send />} busy={busy || running} onClick={() => void send()}>
          Send test
        </Button>
      </div>
      <div aria-live="polite">
        {m.test && error === undefined && (
          <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            {m.test.state === 'arrived' ? (
              <StatusLabel tone="success">The test arrived</StatusLabel>
            ) : m.test.state === 'failed' ? (
              <StatusLabel tone="danger">The test did not arrive</StatusLabel>
            ) : (
              <StatusLabel tone="neutral" icon={Clock}>
                {running ? 'The test is on its way' : 'The test has not arrived yet'}
              </StatusLabel>
            )}
            <span className="num text-xs text-ink-muted">
              Sent {formatDateTime(m.test.sent_at)}
            </span>
            {m.test.state === 'failed' && (
              <span className="text-ink-muted">
                Send it once more. If it fails again, contact support.
              </span>
            )}
            {m.test.state === 'sending' && !running && (
              <Button size="sm" onClick={onReadAgain}>
                Look again
              </Button>
            )}
          </p>
        )}
      </div>
      {error !== undefined && (
        <div className="mt-3">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </section>
  );
}
