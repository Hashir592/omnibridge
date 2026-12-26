/** One expense (EXP-1, EXP-4, EXP-6, FIN-3): its figures, files and history. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { ArrowRightLeft, ChevronLeft, Pencil, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import { ConsoleError, financeApi, type ExpenseDetail } from '../../auth/api.ts';
import { Card, DetailRow, Figure } from '../../components/Card.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { Button } from '../../kit/Button.tsx';
import { ConfirmDialog } from '../../kit/Dialog.tsx';
import { EmptyState, ErrorState } from '../../kit/states.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDateTime, formatPence } from '../../lib/format.ts';
import { formatRate } from '../catalogue/rules.ts';
import { AttachmentsCard } from './attachments.tsx';
import { ExpenseSheet, MoveDialog, PaidDialog } from './expense-form.tsx';
import { ExpenseStatusCell } from './expenses.tsx';
import { CompanyCell, InlineError, useCompanies } from './parts.tsx';
import { HISTORY_ACTION, fieldLabel, historyValue, refusalText } from './rules.ts';

const route = getRouteApi('/finance/expenses/$expenseId');

export function ExpenseDetailPage() {
  return (
    <TabGate tab="finance">
      <Loaded />
    </TabGate>
  );
}

function Loaded() {
  const { expenseId } = route.useParams();
  const { session, persona } = useAppState();
  const query = useQuery({
    queryKey: ['finance', 'expense', expenseId, persona],
    queryFn: () => financeApi.expense(expenseId),
    enabled: !!session,
    retry: (n, e) => !(e instanceof ConsoleError && e.status === 404) && n < 2,
    // A scan takes seconds: look again until every file has its answer.
    refetchInterval: (q) =>
      q.state.data?.attachments.some((a) => a.state === 'scanning') ? 3_000 : false,
  });
  const missing = query.error instanceof ConsoleError && query.error.status === 404;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <Link
          to="/finance/expenses"
          className="-ml-1 inline-flex h-8 items-center gap-1 rounded-ctl px-1 text-13 text-ink-muted hover:text-ink"
        >
          <ChevronLeft className="size-4" aria-hidden /> Back to expenses
        </Link>
        {query.data ? (
          <Detail expense={query.data} />
        ) : query.isError ? (
          <Card className="mt-4 max-w-xl">
            {missing ? (
              <EmptyState
                title="This expense is not available"
                body="It may have been deleted, or it belongs to a company you cannot see."
              />
            ) : (
              <ErrorState
                title="The expense could not load"
                body="The server did not answer. Try again."
                action={{ label: 'Try again', onClick: () => void query.refetch() }}
              />
            )}
          </Card>
        ) : (
          <div aria-busy className="mt-4 h-40" />
        )}
      </div>
    </div>
  );
}

const NotSet = () => <span className="text-ink-muted">Not set</span>;

function Detail({ expense: e }: { expense: ExpenseDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { companies } = useCompanies();
  const [open, setOpen] = useState<'edit' | 'move' | 'paid' | 'delete' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const close = () => {
    setOpen(null);
  };
  const saved = (title: string) => {
    setOpen(null);
    setProblem(null);
    void qc.invalidateQueries({ queryKey: ['finance'] });
    toast({ title, tone: 'success' });
  };
  const remove = async () => {
    setProblem(null);
    try {
      const r = await financeApi.deleteExpense(e.id);
      if (!r.ok) {
        setProblem(refusalText(r, 'The expense could not be deleted. Try again.'));
        return;
      }
      // Leave first: reloading this page's own record would answer 404.
      await navigate({ to: '/finance/expenses' });
      qc.removeQueries({ queryKey: ['finance', 'expense', e.id] });
      saved('Expense deleted');
    } catch {
      setProblem('The server did not answer. Try again.');
    }
  };

  return (
    <>
      <div className="mt-2 flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">
            {e.supplier.name}
          </h1>
          <p className="mt-1 text-13 text-ink-muted">
            {e.category.name}
            {e.invoice_number && (
              <>
                {' '}
                · <span className="ref">{e.invoice_number}</span>
              </>
            )}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {e.status === 'unpaid' && (
            <Button
              variant="primary"
              onClick={() => {
                setOpen('paid');
              }}
            >
              Mark paid
            </Button>
          )}
          <Button
            icon={<Pencil />}
            onClick={() => {
              setOpen('edit');
            }}
          >
            Edit
          </Button>
          {companies.length > 1 && (
            <Button
              icon={<ArrowRightLeft />}
              onClick={() => {
                setOpen('move');
              }}
            >
              Move
            </Button>
          )}
          <Button
            variant="danger"
            icon={<Trash2 />}
            onClick={() => {
              setOpen('delete');
            }}
          >
            Delete
          </Button>
        </div>
      </div>
      {problem && (
        <div className="mt-3">
          <InlineError>{problem}</InlineError>
        </div>
      )}

      <div className="mt-5 grid items-start gap-4 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <Card title="Amount">
            <div className="grid grid-cols-3 gap-4 px-5 py-4">
              <Figure label="Net" value={formatPence(e.net_pence)} />
              <Figure
                label={`VAT at ${formatRate(e.vat_rate_bp)}`}
                value={formatPence(e.vat_pence)}
                {...(e.vat_edited ? { sub: 'Typed from the invoice' } : {})}
              />
              <Figure label="Gross" value={formatPence(e.gross_pence)} />
            </div>
          </Card>
          <Card title="Details">
            <dl className="px-5 py-1.5">
              <DetailRow label="Company">
                <CompanyCell id={e.company_id} />
              </DetailRow>
              <DetailRow label="Status">
                <span className="flex flex-col items-end">
                  <ExpenseStatusCell expense={e} />
                </span>
              </DetailRow>
              <DetailRow label="Invoice date">
                <span className="num">{formatUkDate(e.invoice_date)}</span>
              </DetailRow>
              <DetailRow label="Due date">
                {e.due_date ? <span className="num">{formatUkDate(e.due_date)}</span> : <NotSet />}
              </DetailRow>
              <DetailRow label="Amount typed as">
                {e.basis === 'inclusive' ? 'VAT inclusive' : 'VAT exclusive'}
              </DetailRow>
              <DetailRow label="Supplier VAT number">
                {e.supplier_vat_number ? (
                  <span className="ref">{e.supplier_vat_number}</span>
                ) : (
                  <NotSet />
                )}
              </DetailRow>
              {e.recurring_id && (
                <DetailRow label="Created by">
                  <Link to="/finance/recurring" className="text-brand-600 hover:underline">
                    A recurring entry
                  </Link>
                </DetailRow>
              )}
              {e.carrier_invoice && (
                <DetailRow label="Carrier’s invoice for labels">
                  Yes. The P&L leaves its cost out.
                </DetailRow>
              )}
              {e.ad_invoice && (
                <DetailRow label="Amazon’s invoice for adverts">
                  Yes. The P&L leaves its cost out from the first day of the advert reports.
                </DetailRow>
              )}
              <DetailRow label="Notes">
                {e.notes ? (
                  <span className="break-words whitespace-pre-wrap">{e.notes}</span>
                ) : (
                  <NotSet />
                )}
              </DetailRow>
            </dl>
          </Card>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <AttachmentsCard
            expense={e}
            onChanged={() => void qc.invalidateQueries({ queryKey: ['finance'] })}
          />
          <HistoryCard expense={e} />
        </div>
      </div>

      {open === 'edit' && (
        <ExpenseSheet
          expense={e}
          onClose={close}
          onSaved={() => {
            saved('Expense saved');
          }}
        />
      )}
      {open === 'move' && (
        <MoveDialog
          expense={e}
          onClose={close}
          onSaved={() => {
            saved('Expense moved');
          }}
        />
      )}
      {open === 'paid' && (
        <PaidDialog
          expense={e}
          onClose={close}
          onSaved={() => {
            saved('Marked as paid');
          }}
        />
      )}
      <ConfirmDialog
        open={open === 'delete'}
        onOpenChange={(o) => {
          if (!o) close();
        }}
        title="Delete this expense?"
        description={`${e.supplier.name}, ${formatPence(e.gross_pence)}, and its files are deleted for good.`}
        confirmLabel="Delete expense"
        destructive
        onConfirm={() => void remove()}
      />
    </>
  );
}

/** FIN-3: who changed what, with the reason given for a company other than the purchasing one. */
function HistoryCard({ expense }: { expense: ExpenseDetail }) {
  const { name } = useCompanies();
  return (
    <Card title="History">
      <ol aria-label="History" className="px-5 py-1.5">
        {expense.history.map((h, i) => (
          <li
            key={`${h.at}-${String(i)}`}
            className="border-b border-divider py-2.5 text-13 last:border-0"
          >
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{HISTORY_ACTION[h.action]}</span>
              <span className="text-ink-muted">by {h.user_name ?? 'OmniBridge'}</span>
              <span className="num ml-auto text-xs text-ink-muted">{formatDateTime(h.at)}</span>
            </div>
            {h.reason && <Line label="Reason">{h.reason}</Line>}
            {h.action !== 'created' &&
              h.changes.map((c) => (
                <Line key={c.field} label={fieldLabel(c.field)}>
                  {historyValue(c.field, c.before, name)} to {historyValue(c.field, c.after, name)}
                </Line>
              ))}
          </li>
        ))}
      </ol>
    </Card>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="mt-1 break-words text-ink-muted">
      {label}: <span className="text-ink">{children}</span>
    </p>
  );
}
