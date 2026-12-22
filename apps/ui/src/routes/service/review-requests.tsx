import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import {
  amazonHealthApi,
  type ApiReply,
  type ReviewRequestAccount,
  type ReviewRequests,
} from '../../auth/api.ts';
import { Card, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { useWrite } from '../../components/SaveForm.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog, Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { Switch } from '../../kit/Switch.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatDateTime, formatInt } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { AccountTitle } from '../health/parts.tsx';
import { ServiceShell } from './parts.tsx';
import { MAX_SKUS, readSkus } from './rules.ts';

/** CS-5: Amazon asks the buyer; OmniBridge only names the order. Off until an admin turns it on. */
export function ReviewRequestsPage() {
  return (
    <ServiceShell>
      <Reviews />
    </ServiceShell>
  );
}

function Reviews() {
  const { session, persona, companyId } = useAppState();
  const navigate = useNavigate();
  const q = useQuery({
    queryKey: ['review-requests', persona, companyId],
    queryFn: () => amazonHealthApi.reviewRequests(companyId === 'all' ? undefined : companyId),
    enabled: !!session,
  });
  const admin = session?.user.isAdmin === true;
  if (q.isError)
    return (
      <Card>
        <ErrorState
          title="Review requests could not load"
          body="The server did not answer. Try again; if it keeps failing, check Status."
          action={{ label: 'Try again', onClick: () => void q.refetch() }}
        />
      </Card>
    );
  if (!q.data)
    return (
      <Card>
        <LoadingRows rows={4} />
      </Card>
    );
  if (q.data.accounts.length === 0)
    return (
      <Card>
        <EmptyState
          title={
            companyId === 'all' ? 'No Amazon accounts yet' : 'No Amazon accounts for this company'
          }
          body="Review requests are switched on for each Amazon account once it is connected."
          action={
            admin
              ? { label: 'Open Connections', onClick: () => void navigate({ to: '/connections' }) }
              : undefined
          }
        />
      </Card>
    );
  return (
    <div className="flex flex-col gap-5">
      <Card title="Ask buyers for a review">
        <p className="max-w-3xl px-5 py-3.5 text-13 text-ink-muted">
          Amazon sends the request, in its own words, some days after delivery. Each order is asked
          once at most. OmniBridge gives Amazon the order number only and sends no buyer data.
          Cancelled and refunded orders are left out.
        </p>
        <ul aria-label="Review requests by account" className="border-t border-divider">
          {q.data.accounts.map((a) => (
            <AccountRow key={a.channel_account_id} a={a} admin={admin} />
          ))}
        </ul>
        {!admin && (
          <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
            Only an admin can turn review requests on or off.
          </p>
        )}
      </Card>
      <Recent recent={q.data.recent} />
    </div>
  );
}

const refusal = (r: ApiReply<unknown>): string =>
  r.status === 403
    ? 'Only an admin can change review requests.'
    : r.status === 404
      ? 'This Amazon account is no longer here. Reload the page.'
      : 'The change could not be saved. Try again.';
const LOST = 'The server did not answer, so the change may not be saved. Reload the page to see.';

/**
 * Every write sends both settings of the account, so the answer replaces the stored ones at once:
 * a second change made before the refetch must not send the old values back.
 */
function useSaveSettings(accountId: string) {
  const qc = useQueryClient();
  return async (body: Pick<ReviewRequestAccount, 'enabled' | 'excluded_skus'>) => {
    const r = await amazonHealthApi.setReviewRequests(accountId, body);
    if (r.ok) {
      const saved = r.body as ReviewRequestAccount;
      qc.setQueriesData<ReviewRequests>(
        { queryKey: ['review-requests'] },
        (old) =>
          old && {
            ...old,
            accounts: old.accounts.map((x) => (x.channel_account_id === accountId ? saved : x)),
          },
      );
      void qc.invalidateQueries({ queryKey: ['review-requests'] });
    }
    return r;
  };
}

export function AccountRow({ a, admin }: { a: ReviewRequestAccount; admin: boolean }) {
  const { session } = useAppState();
  const write = useSaveSettings(a.channel_account_id);
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const { error, run } = useWrite<ReviewRequestAccount>(setBusy);
  const name =
    session?.channelAccounts.find((x) => x.id === a.channel_account_id)?.name ?? 'Amazon account';
  const set = (enabled: boolean) =>
    void run(
      () => write({ enabled, excluded_skus: a.excluded_skus }),
      LOST,
      (r) => {
        if (!r.ok) return refusal(r);
        toast({
          title: enabled ? 'Review requests on' : 'Review requests off',
          description: name,
          tone: 'success',
        });
        return undefined;
      },
    );
  const n = a.last_30_days;
  const skus = a.excluded_skus.length;
  return (
    <li className="flex flex-wrap items-center gap-x-8 gap-y-3 border-b border-divider px-5 py-4 last:border-0">
      <div className="min-w-56 flex-1 text-13 font-medium">
        <AccountTitle id={a.channel_account_id} />
      </div>
      <dl aria-label={`${name}, last 30 days`} className="num flex gap-6 text-13">
        {(
          [
            ['Sent', n.sent],
            ['Not eligible', n.not_eligible],
            ['Errors', n.error],
          ] as const
        ).map(([label, count]) => (
          <div key={label} className="flex flex-col">
            <dt className="text-xs text-ink-muted">{label}</dt>
            <dd className="font-semibold">{formatInt(count)}</dd>
          </div>
        ))}
        <div className="flex flex-col">
          <dt className="text-xs text-ink-muted">SKUs left out</dt>
          <dd className="font-semibold">{formatInt(skus)}</dd>
        </div>
      </dl>
      <div className="flex items-center gap-3">
        {admin && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setEditing(true);
            }}
          >
            Edit SKUs left out
          </Button>
        )}
        <span className="flex w-16 items-center justify-end gap-2 text-13">
          {a.enabled ? 'On' : 'Off'}
          {admin && (
            <Switch
              label={`Review requests for ${name}`}
              checked={a.enabled}
              disabled={busy}
              onChange={(on) => {
                if (on) setAsking(true);
                else set(false);
              }}
            />
          )}
        </span>
      </div>
      {error !== undefined && (
        <div className="basis-full">
          <InlineError>{error}</InlineError>
        </div>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Turn on review requests?"
        description={`Once a day, OmniBridge asks Amazon to request a review for each eligible order of ${name}. Amazon then contacts the buyer. A request that was sent cannot be taken back.`}
        confirmLabel="Turn on"
        onConfirm={() => {
          set(true);
        }}
      />
      {editing && (
        <SkusDialog
          a={a}
          name={name}
          onClose={() => {
            setEditing(false);
          }}
        />
      )}
    </li>
  );
}

function SkusDialog({
  a,
  name,
  onClose,
}: {
  a: ReviewRequestAccount;
  name: string;
  onClose: () => void;
}) {
  const id = useId();
  const write = useSaveSettings(a.channel_account_id);
  const toast = useToast();
  const [text, setText] = useState(a.excluded_skus.join('\n'));
  const [wrong, setWrong] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { error, run } = useWrite<ReviewRequestAccount>(setBusy);
  const { skus } = readSkus(text);
  const save = () => {
    const read = readSkus(text);
    setWrong(read.error);
    if (read.error !== undefined) return;
    void run(
      () => write({ enabled: a.enabled, excluded_skus: read.skus }),
      LOST,
      (r) => {
        if (!r.ok) return refusal(r);
        toast({ title: 'SKUs left out saved', description: name, tone: 'success' });
        onClose();
        return undefined;
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Not while saving: the switch behind it would send the SKUs as they were.
        if (!open && !busy) onClose();
      }}
      title="SKUs left out"
      description={`No review is requested for an order of ${name} that has any of these SKUs.`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={id} variant="primary" busy={busy}>
            Save SKUs
          </Button>
        </>
      }
    >
      <form
        id={id}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field
          label="Seller SKUs, one on each line"
          hint={`${formatInt(skus.length)} of ${formatInt(MAX_SKUS)}. Use the SKU as it is on Amazon.`}
          error={wrong}
        >
          <textarea
            aria-label="Seller SKUs, one on each line"
            aria-invalid={wrong !== undefined}
            rows={9}
            spellCheck={false}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setWrong(undefined);
            }}
            className="ref w-full rounded-ctl border border-border bg-card px-3 py-2 text-13 shadow-card outline-none focus:border-brand-600"
          />
        </Field>
        {error !== undefined && (
          <div className="pt-3">
            <InlineError>{error}</InlineError>
          </div>
        )}
      </form>
    </Dialog>
  );
}

function Recent({ recent }: { recent: ReviewRequests['recent'] }) {
  const { session } = useAppState();
  const orders = session?.tabs.includes('orders') === true;
  return (
    <Card title="Latest results">
      {recent.length === 0 ? (
        <EmptyState
          title="No review requests yet"
          body="Results appear here after the first daily run of an account that is switched on."
        />
      ) : (
        <SimpleTable
          label="Latest review requests"
          head={[{ label: 'Order' }, { label: 'Account' }, { label: 'Result' }, { label: 'When' }]}
        >
          {recent.map((x) => (
            <Tr key={`${x.order_id}-${x.at}`}>
              <Td className="ref font-medium whitespace-nowrap">
                {orders ? (
                  <Link
                    to="/orders/$orderId"
                    params={{ orderId: x.order_id }}
                    className="hover:text-brand-600 hover:underline"
                  >
                    {x.order_ref}
                  </Link>
                ) : (
                  x.order_ref
                )}
              </Td>
              <Td className="whitespace-nowrap text-ink-muted">
                {session?.channelAccounts.find((a) => a.id === x.channel_account_id)?.name ??
                  'Amazon account'}
              </Td>
              <Td className="whitespace-nowrap">
                {x.result === 'sent' ? (
                  <StatusLabel tone="success">Sent</StatusLabel>
                ) : x.result === 'not_eligible' ? (
                  <StatusLabel tone="neutral">Not eligible</StatusLabel>
                ) : (
                  <StatusLabel tone="warning">Error</StatusLabel>
                )}
              </Td>
              <Td className="num whitespace-nowrap text-ink-muted">{formatDateTime(x.at)}</Td>
            </Tr>
          ))}
        </SimpleTable>
      )}
    </Card>
  );
}
