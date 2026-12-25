/**
 * Sending edits (AD-2, SAFE-1): every edit is checked first, a bulk one or one that more than
 * doubles is asked about with each account by name, and then it waits until Amazon has it.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useCompanyNames } from '../../app/companies.ts';
import type { ApiProblem } from '../../auth/api.ts';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { formatPence } from '../../lib/format.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { counted } from '../sales-profit-rules.ts';
import { adsApi, type AdsEdit, type AdsEditPreview, type AdsEditsQueued } from './api.ts';
import { amount, LIMITS, pounds, PROBLEM } from './rules.ts';

interface Edits {
  /** True when they were sent. False: refused, or the user said no. */
  send: (edits: AdsEdit[]) => Promise<boolean>;
  busy: boolean;
}
const Ctx = createContext<Edits>({ send: () => Promise.resolve(false), busy: false });
export const useEdits = () => useContext(Ctx);

interface Asking {
  edits: AdsEdit[];
  preview: AdsEditPreview;
  answer: (sent: boolean) => void;
}

export function EditsProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [batches, setBatches] = useState<string[]>([]);

  const post = useCallback(
    async (edits: AdsEdit[], confirmed: boolean): Promise<boolean> => {
      const r = await adsApi.send(edits, confirmed).catch(() => undefined);
      if (!r?.ok) {
        toast({
          title:
            !r || r.status >= 500
              ? 'It is not clear whether the change was sent'
              : 'Nothing was sent to Amazon',
          description:
            !r || r.status >= 500
              ? 'No clear answer came. Look at Changes before you try again.'
              : (r.body as ApiProblem | undefined)?.code === 'edit_refused'
                ? 'A value changed in the meantime. Look again and try once more.'
                : 'Try again in a few minutes.',
          tone: 'error',
        });
        void qc.invalidateQueries({ queryKey: ['ads'] });
        return false;
      }
      const { batch_id, queued } = r.body as AdsEditsQueued;
      setBatches((b) => [...b, batch_id]);
      toast({
        title: `${counted(queued, 'change', 'changes')} on the way to Amazon`,
        description: 'It shows as waiting until Amazon has it.',
        tone: 'info',
      });
      void qc.invalidateQueries({ queryKey: ['ads'] });
      return true;
    },
    [qc, toast],
  );

  const send = useCallback(
    async (edits: AdsEdit[]) => {
      setBusy(true);
      try {
        const r = await adsApi.preview(edits).catch(() => undefined);
        if (!r?.ok) {
          toast({
            title: 'The change could not be checked, so nothing was sent',
            description: 'Try again in a few minutes.',
            tone: 'error',
          });
          return false;
        }
        const preview = r.body as AdsEditPreview;
        if (preview.confirm.length === 0 && preview.items.every((i) => i.problem === null))
          return await post(edits, false);
        return await new Promise<boolean>((answer) => {
          setAsking({ edits, preview, answer });
        });
      } finally {
        setBusy(false);
      }
    },
    [post, toast],
  );
  const value = useMemo(() => ({ send, busy }), [send, busy]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {batches.map((id) => (
        <BatchWatch
          key={id}
          id={id}
          onOver={() => {
            setBatches((b) => b.filter((x) => x !== id));
          }}
        />
      ))}
      {asking && (
        <ConfirmEdits
          {...asking}
          onSend={(edits) => post(edits, true)}
          onOver={(sent) => {
            setAsking(null);
            asking.answer(sent);
          }}
        />
      )}
    </Ctx.Provider>
  );
}

/** Follows one request until none of its edits waits, then says what became of them. */
function BatchWatch({ id, onOver }: { id: string; onOver: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const told = useRef(false);
  const started = useRef(Date.now());
  const q = useQuery({
    queryKey: ['ads', 'batch', id],
    queryFn: async () => {
      const [waiting, sending, failed] = await Promise.all(
        (['waiting', 'sending', 'failed'] as const).map((state) =>
          adsApi.changes({ batch_id: id, state, page: 1, limit: 20 }),
        ),
      );
      return {
        open: (waiting?.total ?? 0) + (sending?.total ?? 0),
        failed: failed?.total ?? 0,
        first: failed?.items[0],
      };
    },
    // A paused account lets its edits wait for hours: look less often after the first minute.
    refetchInterval: () => (Date.now() - started.current < 60_000 ? 2_500 : 30_000),
  });
  const d = q.data;
  useEffect(() => {
    if (!d || d.open > 0 || told.current) return;
    told.current = true;
    void qc.invalidateQueries({ queryKey: ['ads'] });
    toast(
      d.failed === 0
        ? { title: 'Amazon has your change', tone: 'success' }
        : {
            title: `${counted(d.failed, 'change was', 'changes were')} not done`,
            description: d.first?.problem
              ? `${d.first.label}: ${PROBLEM[d.first.problem]}`
              : 'See Changes for the reason.',
            tone: 'error',
          },
    );
    onOver();
  }, [d, onOver, qc, toast]);
  return null;
}

/** SAFE-1: what is wrong, what more than doubles, and which accounts it goes to. */
function ConfirmEdits({
  edits,
  preview: p,
  onSend,
  onOver,
}: Asking & { onSend: (edits: AdsEdit[]) => Promise<boolean>; onOver: (sent: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const company = useCompanyNames();
  const bad = p.items.filter((i) => i.problem !== null);
  const good = edits.filter((_, i) => p.items[i]?.problem === null);
  const doubles = p.items.flatMap((i, n) => {
    const e = edits[n];
    if (!i.more_than_double || i.problem !== null || !e) return [];
    // A keyword without a bid of its own runs on its ad group's: there is no old value to name.
    const from = 'from_pence' in e ? e.from_pence : null;
    const to = 'amount_pence' in e ? e.amount_pence : 'bid_pence' in e ? e.bid_pence : null;
    return [
      {
        label: i.label,
        note:
          to === null
            ? ''
            : from === null
              ? `To ${formatPence(to)}`
              : `From ${formatPence(from)} to ${formatPence(to)}`,
      },
    ];
  });
  const budget = edits.some((e) => e.kind === 'campaign_budget');
  const title =
    good.length === 0
      ? 'This cannot be changed'
      : doubles.length > 0
        ? 'This more than doubles. Send it?'
        : `Send ${counted(good.length, 'change', 'changes')} to Amazon?`;
  return (
    <Dialog
      open
      title={title}
      onOpenChange={(o) => {
        if (!o && !busy) onOver(false);
      }}
      footer={
        <>
          <Button
            disabled={busy}
            onClick={() => {
              onOver(false);
            }}
          >
            {good.length === 0 ? 'Close' : 'Cancel'}
          </Button>
          {good.length > 0 && (
            <Button
              variant="primary"
              busy={busy}
              onClick={() => {
                setBusy(true);
                void onSend(good).then(onOver);
              }}
            >
              Send {counted(good.length, 'change', 'changes')}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {bad.length > 0 && (
          <Listed
            title={`${counted(bad.length, 'change cannot', 'changes cannot')} be sent`}
            items={bad.map((i) => ({
              label: i.label,
              note: i.problem === null ? '' : PROBLEM[i.problem],
            }))}
            warn
          />
        )}
        {doubles.length > 0 && <Listed title="More than twice what it was" items={doubles} warn />}
        {good.length > 0 && (
          <>
            <Listed
              title={
                p.accounts.length === 1 ? 'It goes to this account' : 'It goes to these accounts'
              }
              items={p.accounts.map((a) => ({
                label: a.display_name,
                note: [
                  company(a.company_id)?.name,
                  a.paused && 'Its kill switch is on, so the changes wait until it is off',
                ]
                  .filter(Boolean)
                  .join('. '),
              }))}
            />
            {budget && (
              <p className="num">
                The daily budgets of these campaigns then add up to{' '}
                <strong className="font-semibold">
                  {formatPence(p.daily_budgets_after_pence)}
                </strong>
                . Amazon can spend up to twice a daily budget on one day.
              </p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

function Listed({
  title,
  items,
  warn,
}: {
  title: string;
  items: Array<{ label: string; note: string }>;
  warn?: boolean;
}) {
  return (
    <div>
      <p className="flex items-center gap-1.5 font-medium">
        {warn && <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />}
        {title}
      </p>
      <ul className="mt-1.5 max-h-48 divide-y divide-divider overflow-y-auto border-y border-divider">
        {items.map((i, n) => (
          <li key={`${i.label}-${String(n)}`} className="py-2">
            {i.label}
            {i.note && <span className="block text-xs text-ink-muted">{i.note}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface MoneyEdit {
  /** What it is of, for example the campaign's name. */
  of: string;
  what: 'budget' | 'lifetime budget' | 'bid';
  from: number | null;
  /** For a bid of its own that is not set: the ad group's default. */
  fallback?: number | null;
  edit: (pence: number) => AdsEdit;
}

/** A new budget or bid. The value the user saw goes with it. */
export function MoneyDialog({ m, onClose }: { m: MoneyEdit; onClose: () => void }) {
  const { send, busy } = useEdits();
  const seen = m.from ?? m.fallback ?? null;
  const [typed, setTyped] = useState(seen === null ? '' : pounds(seen));
  const [error, setError] = useState<string>();
  const limits =
    m.what === 'bid'
      ? LIMITS.bid
      : m.what === 'budget'
        ? LIMITS.budget
        : ([10_000, 2_000_000_000] as const);
  const now = amount(typed, limits).pence;
  const doubles = now !== undefined && seen !== null && now > 2 * seen;
  const save = async () => {
    const a = amount(typed, limits);
    if (a.pence === undefined) {
      setError(a.error);
      return;
    }
    if (a.pence === m.from) {
      setError('This is the value it has now.');
      return;
    }
    if (await send([m.edit(a.pence)])) onClose();
  };
  return (
    <Dialog
      open
      size="sm"
      title={
        m.what === 'bid'
          ? 'Change the bid'
          : `Change the ${m.what === 'budget' ? 'daily budget' : m.what}`
      }
      description={m.of}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Send to Amazon
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field
          label={m.what === 'bid' ? 'New bid in pounds' : 'New budget in pounds'}
          error={error}
          hint={
            seen === null
              ? undefined
              : `Now ${formatPence(seen)}${m.from === null ? ', the default bid of the ad group' : ''}`
          }
        >
          <Input
            inputMode="decimal"
            autoFocus
            value={typed}
            onChange={(v) => {
              setTyped(v);
              setError(undefined);
            }}
          />
        </Field>
        {doubles && (
          <p className="flex items-start gap-1.5" role="status">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            More than twice what it is now. You are asked once more before it goes.
          </p>
        )}
        {m.what === 'budget' && (
          <p className="text-ink-muted">
            Amazon can spend up to twice the daily budget on one day. Over a month it keeps to the
            budget times the days.
          </p>
        )}
      </form>
    </Dialog>
  );
}
export { InlineError };
