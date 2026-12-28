/**
 * VAT (VQ-1 to VQ-4): a company's periods, the settlement of one, and filing it. Every figure opens
 * its rows. EBAY-11: the part per account is a plain table by name; nothing compares channels.
 */
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { Lock, LockOpen } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Card, Figure, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { FigureButton, Statement, type StatementLine } from '../../components/Statement.tsx';
import { SignalLabel, StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { cn } from '../../lib/cn.ts';
import { VAT_PERIOD } from '../../lib/companyForm.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatDateTime, formatInt, formatPence } from '../../lib/format.ts';
import {
  figuresApi,
  type DayRange,
  type VatCycle,
  type VatFigure,
  type VatLine,
  type VatPeriods,
  type VatSettlement,
} from './figures-api.ts';
import {
  AccountCell,
  codeOf,
  DaysFilter,
  FigureRowsDialog,
  LoadFailed,
  SourceNotes,
  useAccounts,
  useAdmin,
  useFinance,
  useRefresh,
  useSaved,
  type OpenFigure,
} from './figures-parts.tsx';
import {
  filingNews,
  PERIOD_STATE,
  periodToShow,
  rangeProblem,
  rangeText,
  settlementText,
  vatLineNote,
  vatLineText,
  vatSide,
  type FilingNews,
  type VatSide,
} from './figures-rules.ts';
import {
  FinancePageShell,
  InlineError,
  ReasonDialog,
  useCompanies,
  useCompanyFilter,
  useSubmit,
} from './parts.tsx';

export interface VatSearch {
  /** The company, while the switcher shows them all. */
  company?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

const route = getRouteApi('/finance');

export function VatPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/finance' });
  const { companies, ready } = useCompanies();
  const filter = useCompanyFilter();
  const set = (patch: VatSearch) =>
    void navigate({ search: (prev: VatSearch) => ({ ...prev, ...patch }), replace: true });
  const companyId =
    filter ?? companies.find((c) => c.id === search.company)?.id ?? companies[0]?.id ?? '';
  const q = useFinance(['vat-periods', companyId], () => figuresApi.vatPeriods(companyId), {
    enabled: companyId !== '',
    fresh: true,
  });
  return (
    <FinancePageShell>
      {companyId !== '' && <SourceNotes key={companyId} companyId={companyId} />}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        {filter === undefined && companies.length > 1 && (
          <div className="w-60">
            <Select
              label="Company"
              options={companies.map((c) => ({ value: c.id, label: c.trading_name }))}
              value={companyId}
              onChange={(id) => {
                set({ company: id ?? undefined, from: undefined, to: undefined });
              }}
            />
          </div>
        )}
        {q.data && <Cycle key={`${companyId}|${q.data.cycle}`} periods={q.data} />}
      </div>
      {ready && companies.length === 0 ? (
        <Card>
          <EmptyState
            title="No VAT periods available"
            body="Check which companies you can access in the company switcher."
          />
        </Card>
      ) : q.isError ? (
        <Card>
          <LoadFailed what="The VAT periods" retry={() => void q.refetch()} />
        </Card>
      ) : !q.data ? (
        <Card>
          <LoadingRows rows={6} />
        </Card>
      ) : (
        <Periods periods={q.data} search={search} onPick={set} />
      )}
    </FinancePageShell>
  );
}

/** VQ-1: the cycle stands out until an admin confirms it from the company's HMRC account. */
function Cycle({ periods: p }: { periods: VatPeriods }) {
  const admin = useAdmin();
  const saved = useSaved();
  const s = useSubmit<{ applies_from: string }>();
  const [cycle, setCycle] = useState<VatCycle>(p.cycle);
  const [changing, setChanging] = useState(false);
  const save = () =>
    s.submit(
      () => figuresApi.confirmCycle(p.company_id, cycle),
      'The VAT period could not be saved. Try again.',
      (b) => {
        setChanging(false);
        saved(`VAT period confirmed. It applies from ${formatUkDate(b.applies_from)}.`);
      },
    );
  const editing = admin && (changing || !p.cycle_confirmed);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-13">
      <span className="text-ink-muted">
        VAT number{' '}
        {p.vat_number ? <span className="ref text-ink">{p.vat_number}</span> : 'not entered'}
      </span>
      {editing ? (
        <div className="w-80 max-w-full">
          <Select
            label="VAT period"
            options={Object.entries(VAT_PERIOD).map(([value, label]) => ({ value, label }))}
            value={cycle}
            onChange={(v) => {
              if (v) setCycle(v as VatCycle);
            }}
          />
        </div>
      ) : (
        <span>{VAT_PERIOD[p.cycle]}</span>
      )}
      {!p.cycle_confirmed && (
        <span className="font-medium">
          <StatusLabel tone="warning">
            Not confirmed. {admin ? 'Check it in' : 'An admin checks it in'} the company’s HMRC VAT
            account.
          </StatusLabel>
        </span>
      )}
      {editing ? (
        <span className="flex gap-2">
          <Button size="sm" variant="primary" busy={s.busy} onClick={() => void save()}>
            Confirm
          </Button>
          {p.cycle_confirmed && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setCycle(p.cycle);
                setChanging(false);
              }}
            >
              Cancel
            </Button>
          )}
        </span>
      ) : (
        admin && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setChanging(true);
            }}
          >
            Change
          </Button>
        )
      )}
      {editing && p.cycle_confirmed && (
        <span className="text-xs text-ink-muted">Filed periods stay as they are.</span>
      )}
      {s.refusal && <InlineError>{s.refusal}</InlineError>}
    </div>
  );
}

function Periods({
  periods,
  search,
  onPick,
}: {
  periods: VatPeriods;
  search: VatSearch;
  onPick: (patch: VatSearch) => void;
}) {
  const first = periodToShow(periods.items);
  const range: DayRange | undefined =
    search.from && search.to
      ? { from: search.from, to: search.to }
      : first && { from: first.from, to: first.to };
  const problem = range ? rangeProblem(range) : null;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[272px_minmax(0,1fr)]">
      <Card title="Periods">
        {periods.items.length === 0 ? (
          <p className="px-5 py-4 text-13 text-ink-muted">
            Periods appear with the first sale, fee or expense.
          </p>
        ) : (
          <ul aria-label="VAT periods">
            {periods.items.map((p) => {
              const on = p.from === range?.from && p.to === range.to;
              const st = PERIOD_STATE[p.state];
              return (
                <li key={p.from} className="border-b border-divider">
                  <button
                    type="button"
                    aria-current={on ? 'true' : undefined}
                    onClick={() => {
                      onPick({ from: p.from, to: p.to });
                    }}
                    className={cn(
                      'flex w-full flex-col gap-1 px-5 py-3 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-brand-600',
                      on ? 'bg-selected' : 'hover:bg-hover',
                    )}
                  >
                    <span className="num text-13 font-medium">
                      {formatUkDate(p.from)} to {formatUkDate(p.to)}
                    </span>
                    <span className="flex items-center justify-between gap-2">
                      <StatusLabel tone={st.tone} {...(p.state === 'filed' ? { icon: Lock } : {})}>
                        {st.label}
                      </StatusLabel>
                      <span className="num text-13">{formatPence(p.settlement_pence)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-col gap-2 px-5 py-3.5 [&_label]:w-9">
          <span className="text-xs text-ink-muted">Other dates</span>
          <DaysFilter
            from={range?.from}
            to={range?.to}
            onChange={(patch) => {
              onPick({ from: range?.from, to: range?.to, ...patch });
            }}
          />
          {problem && <InlineError>{problem}</InlineError>}
        </div>
      </Card>
      {range && !problem && (
        <Settlement
          key={`${periods.company_id}|${range.from}|${range.to}`}
          companyId={periods.company_id}
          range={range}
          onStay={() => {
            onPick({ from: range.from, to: range.to });
          }}
        />
      )}
    </div>
  );
}

function Settlement({
  companyId,
  range,
  onStay,
}: {
  companyId: string;
  range: DayRange;
  /** Puts this period in the address: filing or unlocking it would else move on to another one. */
  onStay: () => void;
}) {
  const admin = useAdmin();
  const { name } = useCompanies();
  const { account } = useAccounts();
  const [figure, setFigure] = useState<OpenFigure | null>(null);
  const [open, setOpen] = useState<'file' | 'unlock' | null>(null);
  const q = useFinance(
    ['vat-settlement', companyId, range.from, range.to],
    () => figuresApi.settlement(companyId, range),
    { fresh: true },
  );
  if (q.isError)
    return (
      <Card>
        <LoadFailed what="The settlement" retry={() => void q.refetch()} />
      </Card>
    );
  const s = q.data;
  if (!s)
    return (
      <Card>
        <LoadingRows rows={8} />
      </Card>
    );
  const show = (f: Pick<VatFigure, 'line' | 'rate_bp'>, accountId?: string) => {
    const of = accountId ? account(accountId)?.name : undefined;
    setFigure({
      title: vatLineText(f),
      sub: [of ?? name(companyId), rangeText(range)].filter(Boolean).join(' · '),
      key: ['vat', companyId, range.from, range.to, f.line, f.rate_bp, accountId],
      read: (page, limit) =>
        figuresApi.vatRows(companyId, {
          line: f.line,
          ...range,
          rate_bp: f.rate_bp ?? undefined,
          channel_account_id: accountId,
          page,
          limit,
        }),
    });
  };
  const line = (f: VatFigure): StatementLine => ({
    label: vatLineText(f),
    values: [f.amount_pence],
    ...(vatLineNote(f.line) ? { note: vatLineNote(f.line) } : {}),
    ...(f.derived
      ? {
          signal: (
            <SignalLabel signal="Derived" title="Some of it is worked out from the fee type" />
          ),
        }
      : {}),
    onOpen: () => {
      show(f);
    },
  });
  const side = (x: VatSide) => s.figures.filter((f) => vatSide(f.line) === x).map(line);
  const p = s.period;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card
        title={rangeText(range)}
        aside={
          p && (
            <>
              <StatusLabel
                tone={PERIOD_STATE[p.state].tone}
                {...(p.state === 'filed' ? { icon: Lock } : {})}
              >
                {PERIOD_STATE[p.state].label}
              </StatusLabel>
              {admin && p.state === 'open' && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Lock />}
                  onClick={() => {
                    onStay();
                    setOpen('file');
                  }}
                >
                  Mark as filed
                </Button>
              )}
              {admin && p.state === 'filed' && (
                <Button
                  size="sm"
                  icon={<LockOpen />}
                  onClick={() => {
                    onStay();
                    setOpen('unlock');
                  }}
                >
                  Unlock
                </Button>
              )}
            </>
          )
        }
      >
        <div className="flex flex-wrap items-end gap-x-10 gap-y-4 border-b border-divider px-5 py-4">
          <div>
            <div className="text-xs text-ink-muted">{settlementText(s.settlement_pence)}</div>
            <div className="num mt-1 text-[28px] leading-8 font-semibold tracking-[-0.02em]">
              {formatPence(Math.abs(s.settlement_pence))}
            </div>
          </div>
          <Figure label="VAT owed" value={formatPence(s.payable_pence)} />
          <Figure label="VAT claimed" value={formatPence(s.claimable_pence)} />
          {p && (
            <Figure
              label={p.state === 'filed' ? 'Filed' : 'Return and payment due'}
              value={
                p.state === 'filed' && p.filed_at
                  ? formatDateTime(p.filed_at).slice(0, 10)
                  : formatUkDate(p.due_on)
              }
              {...(p.state === 'filed'
                ? { sub: `by ${p.filed_by_name ?? 'someone who left'}` }
                : {})}
            />
          )}
          {s.from_filing && (
            <p className="text-13 text-ink-muted">These are the figures as filed.</p>
          )}
          {!p && (
            <p className="text-13 text-ink-muted">
              Not a VAT period of this company, so it cannot be filed.
            </p>
          )}
        </div>
        <Checks checks={s.checks} filed={s.from_filing} />
        <Statement
          label="VAT settlement"
          columns={['Amount']}
          lines={[
            { label: 'Owed to HMRC', kind: 'heading' },
            ...side('payable'),
            { label: 'VAT owed', kind: 'subtotal', values: [s.payable_pence] },
            { label: 'Claimed from HMRC', kind: 'heading' },
            ...side('claimable'),
            { label: 'VAT claimed', kind: 'subtotal', values: [s.claimable_pence] },
            {
              label: settlementText(s.settlement_pence),
              note: 'VAT owed less VAT claimed',
              kind: 'total',
              values: [Math.abs(s.settlement_pence)],
            },
            { label: 'For your information, never added above', kind: 'heading' },
            ...side('information'),
          ]}
        />
      </Card>
      <ByAccount settlement={s} onOpen={show} />
      {s.history.length > 0 && <History history={s.history} />}
      {figure && (
        <FigureRowsDialog
          figure={figure}
          onClose={() => {
            setFigure(null);
          }}
        />
      )}
      {open === 'file' && (
        <FileDialog
          settlement={s}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
      {open === 'unlock' && (
        <UnlockDialog
          settlement={s}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </div>
  );
}

const count = (n: number, one: string, many: string) => `${formatInt(n)} ${n === 1 ? one : many}`;

type VatChecks = VatSettlement['checks'];
type CheckLine = { key: keyof VatChecks; text: ReactNode };

/** What to look at before filing. None of it stops the filing. */
function checkLines(c: VatChecks): CheckLine[] {
  return [
    ...(c.undecided_fee_types > 0
      ? [
          {
            key: 'undecided_fee_types' as const,
            text: (
              <>
                {count(c.undecided_fee_types, 'fee type is', 'fee types are')} not decided, so no
                VAT is claimed on {c.undecided_fee_types === 1 ? 'it' : 'them'}.{' '}
                <Link
                  to="/finance/fees"
                  search={{ view: 'types' }}
                  className="text-brand-600 hover:underline"
                >
                  See the fee types
                </Link>
              </>
            ),
          },
        ]
      : []),
    ...(c.provisional_order_lines > 0
      ? [
          {
            key: 'provisional_order_lines' as const,
            text: `${count(c.provisional_order_lines, 'order line has', 'order lines have')} no VAT rate yet, so a stand-in rate counts.`,
          },
        ]
      : []),
    ...(c.late_rows > 0
      ? [
          {
            key: 'late_rows' as const,
            text: `${count(c.late_rows, 'row belongs', 'rows belong')} to an earlier period that was filed already, and ${c.late_rows === 1 ? 'counts' : 'count'} here.`,
          },
        ]
      : []),
  ];
}
const NO_MORE: Record<keyof VatChecks, string> = {
  undecided_fee_types: 'No fee type waits for a decision any more.',
  provisional_order_lines: 'No order line waits for its VAT rate any more.',
  late_rows: 'No row of an earlier period counts here any more.',
};

/** `was`: the checks the admin saw before, so that what is new stands out. */
function Checks({
  checks,
  was,
  filed = false,
}: {
  checks: VatChecks;
  was?: VatChecks | undefined;
  filed?: boolean;
}) {
  const lines = checkLines(checks);
  const gone = (Object.keys(NO_MORE) as Array<keyof VatChecks>).filter(
    (k) => was && was[k] > 0 && checks[k] === 0,
  );
  if (lines.length === 0 && gone.length === 0) return null;
  return (
    <div className="border-b border-divider px-5 py-3.5">
      <h3 className="text-13 font-medium">{filed ? 'Noted' : 'To check before you file'}</h3>
      <ul className="mt-2 flex flex-col gap-1.5">
        {lines.map((l) => {
          const changed = was !== undefined && was[l.key] !== checks[l.key];
          return (
            <li key={l.key} className="flex items-start gap-2 text-13">
              <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-warning" />
              <span>
                {changed && (
                  <span className="font-semibold">
                    {was[l.key] === 0 ? 'New: ' : `Changed, was ${formatInt(was[l.key])}: `}
                  </span>
                )}
                {l.text}
              </span>
            </li>
          );
        })}
        {gone.map((k) => (
          <li key={k} className="flex items-start gap-2 text-13">
            <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-success" />
            <span>
              <span className="font-semibold">Changed, was {formatInt(was?.[k] ?? 0)}: </span>
              {NO_MORE[k]}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** VQ-4: one row per account, by name. Only lines that some account has. */
function ByAccount({
  settlement: s,
  onOpen,
}: {
  settlement: VatSettlement;
  onOpen: (f: Pick<VatFigure, 'line' | 'rate_bp'>, accountId: string) => void;
}) {
  const { account } = useAccounts();
  if (s.accounts.length === 0) return null;
  const same = (a: Pick<VatFigure, 'line' | 'rate_bp'>, b: Pick<VatFigure, 'line' | 'rate_bp'>) =>
    a.line === b.line && a.rate_bp === b.rate_bp;
  const lines: Array<{ line: VatLine; rate_bp: number | null }> = s.figures.filter((f) =>
    s.accounts.some((a) => a.figures.some((x) => same(x, f) && x.amount_pence !== 0)),
  );
  return (
    <Card title="By channel account">
      <SimpleTable
        label="VAT by channel account"
        head={[
          { label: 'Channel account' },
          ...lines.map((l) => ({
            label: vatLineText(l),
            align: 'right' as const,
            className: 'min-w-24 whitespace-normal py-2',
          })),
        ]}
      >
        {s.accounts.map((a) => (
          <Tr key={a.channel_account_id}>
            <Td className="whitespace-nowrap">
              <AccountCell id={a.channel_account_id} />
            </Td>
            {lines.map((l) => {
              const f = a.figures.find((x) => same(x, l));
              return (
                <Td key={vatLineText(l)} align="right">
                  {f ? (
                    <FigureButton
                      pence={f.amount_pence}
                      of={`${vatLineText(l)}, ${account(a.channel_account_id)?.name ?? 'account'}`}
                      onClick={() => {
                        onOpen(l, a.channel_account_id);
                      }}
                    />
                  ) : (
                    <span className="text-ink-faint">-</span>
                  )}
                </Td>
              );
            })}
          </Tr>
        ))}
      </SimpleTable>
      <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
        Expenses and transfers belong to no account, so they are in the settlement only.
      </p>
    </Card>
  );
}

function History({ history }: { history: VatSettlement['history'] }) {
  return (
    <Card title="Filing history">
      <ol aria-label="Filing history" className="px-5 py-1.5">
        {history.map((h) => (
          <li key={h.at} className="border-b border-divider py-2.5 text-13 last:border-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{h.action === 'filed' ? 'Filed' : 'Unlocked'}</span>
              <span className="text-ink-muted">by {h.user_name ?? 'someone who left'}</span>
              <span className="num ml-auto text-xs text-ink-muted">{formatDateTime(h.at)}</span>
            </div>
            <p className="mt-1 text-ink-muted">
              {settlementText(h.settlement_pence)}:{' '}
              <span className="num text-ink">{formatPence(Math.abs(h.settlement_pence))}</span>
            </p>
            {h.reason && (
              <p className="mt-1 break-words text-ink-muted">
                Reason: <span className="text-ink">{h.reason}</span>
              </p>
            )}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/**
 * VQ-3: files what the admin sees here. If a figure or a check changed meanwhile, it shows what is new
 * and asks again.
 */
function FileDialog({
  settlement: s,
  onClose,
}: {
  settlement: VatSettlement;
  onClose: () => void;
}) {
  const saved = useSaved();
  const refresh = useRefresh();
  const f = useSubmit<VatSettlement>();
  const [seen, setSeen] = useState(s);
  const changed = seen.figures_key !== s.figures_key;
  const [refused, setRefused] = useState(false);
  const news = changed ? filingNews(s, seen) : null;
  const file = () =>
    f.submit(
      () => figuresApi.file(s.company_id, { from: s.from, to: s.to }, s.figures_key),
      'The period could not be filed. Try again.',
      () => {
        saved('Period filed and locked');
        onClose();
      },
      (r) => {
        const code = codeOf(r);
        if (code !== 'figures_changed' && code !== 'conflict') return false;
        refresh();
        if (code === 'conflict') return false;
        setSeen(s);
        setRefused(true);
        return true;
      },
    );
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !f.busy) onClose();
      }}
      title={`File ${rangeText(s)}?`}
      description="This locks the period. Records dated in it cannot be created, changed or deleted. Anything late counts in the next open period. An admin can unlock it, with a reason."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            busy={f.busy}
            disabled={refused && !changed}
            onClick={() => {
              setRefused(false);
              setSeen(s);
              void file();
            }}
          >
            {news === 'figures'
              ? 'File the new figures'
              : news
                ? 'File and lock anyway'
                : 'File and lock'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {(news ?? refused) && (
          <InlineError>
            {news ? NEWS[news] : 'Something changed since you looked. Reading it again…'}
          </InlineError>
        )}
        <dl className="num grid gap-x-4 gap-y-2.5 sm:grid-cols-3">
          {(
            [
              ['VAT owed', s.payable_pence, seen.payable_pence],
              ['VAT claimed', s.claimable_pence, seen.claimable_pence],
              [
                settlementText(s.settlement_pence),
                Math.abs(s.settlement_pence),
                Math.abs(seen.settlement_pence),
              ],
            ] as const
          ).map(([label, now, was]) => (
            // On a phone a label and its amount share a line: three columns do not fit there.
            <div
              key={label}
              className="flex flex-wrap items-baseline justify-between gap-x-4 sm:block"
            >
              <dt className="text-xs text-ink-muted">{label}</dt>
              <dd className="text-lg font-semibold sm:mt-1">{formatPence(now)}</dd>
              {changed && now !== was && (
                <dd className="w-full text-right text-xs text-ink-muted sm:text-left">
                  was {formatPence(was)}
                </dd>
              )}
            </div>
          ))}
        </dl>
        <div className="-mx-5 -mb-2 border-t border-divider empty:hidden [&>div]:border-b-0">
          <Checks checks={s.checks} was={changed ? seen.checks : undefined} />
        </div>
        {f.refusal && <InlineError>{f.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}

const NEWS: Record<FilingNews, string> = {
  figures: 'The figures changed since you looked. Check the new ones first.',
  checks:
    'Every amount is the same, but what there is to check changed since you looked. Look at it below, then file or cancel.',
  others:
    'Every amount is the same, but other fee types or order lines are waiting to be checked than when you looked. Look at them first, then file or cancel.',
};

function UnlockDialog({
  settlement: s,
  onClose,
}: {
  settlement: VatSettlement;
  onClose: () => void;
}) {
  const saved = useSaved();
  const u = useSubmit<VatSettlement>();
  return (
    <ReasonDialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Unlock ${rangeText(s)}?`}
      description="Records in this period can be changed again, and its figures are worked out new. Late rows that already count in a later period stay there."
      confirmLabel="Unlock"
      kept="It is kept in the filing history."
      busy={u.busy}
      refusal={u.refusal ?? u.errors.reason ?? null}
      onConfirm={(reason) =>
        void u.submit(
          () => figuresApi.unlock(s.company_id, { from: s.from, to: s.to }, reason),
          'The period could not be unlocked. Try again.',
          () => {
            saved('Period unlocked');
            onClose();
          },
        )
      }
    />
  );
}
