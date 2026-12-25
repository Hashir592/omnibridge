import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { Pager } from '../../kit/table/Pager.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatPence, formatWhen } from '../../lib/format.ts';
import type { PageSize } from '../../lib/paging.ts';
import { counted } from '../sales-profit-rules.ts';
import { adsApi, type AdsRule, type AdsRuleRunItem } from './api.ts';
import { FromTo } from './changes.tsx';
import { Failed } from './parts.tsx';
import {
  CHANGE_STATE,
  ITEM_ACTION,
  PROBLEM,
  runText,
  share,
  SKIPPED,
  STOPPED,
  targetText,
} from './rules.ts';
import { useRuleAction } from './rule-action.ts';

/** One run: every item with its old and new value, or why it was left alone (AD-3). */
export function RunDialog({
  id,
  rules,
  isAdmin,
  onClose,
}: {
  id: string;
  rules: AdsRule[];
  isAdmin: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { persona } = useAppState();
  const { busy, run: act } = useRuleAction();
  const [page, setPage] = useState(1);
  const [size, setSize] = useState<PageSize>(50);
  const q = useQuery({
    queryKey: ['ads', 'run', persona, id, page, size],
    queryFn: () => adsApi.run(id, page, size),
    placeholderData: keepPreviousData,
    refetchInterval: (s) => (s.state.data?.run.state === 'running' ? 2_000 : false),
  });
  const run = q.data?.run;
  const over = run !== undefined && run.state !== 'running';
  // The finished dry run is what lets the rule be switched on: read the rules again.
  useEffect(() => {
    if (over) void qc.invalidateQueries({ queryKey: ['ads', 'rules'] });
  }, [over, qc]);
  const rule = rules.find((r) => r.id === run?.rule_id);
  const mayOn =
    isAdmin &&
    run?.dry === true &&
    run.state === 'done' &&
    rule !== undefined &&
    !rule.on &&
    rule.dry_run !== null &&
    rule.version === run.rule_version;
  return (
    <Dialog
      open
      size="xl"
      title={run ? `${run.dry ? 'Dry run' : 'Run'} of “${run.rule_name}”` : 'Run'}
      description={
        run && (
          <span className="num">
            {formatWhen(run.started_at)}
            {run.range &&
              `, on the figures of ${formatUkDate(run.range.from)} to ${formatUkDate(run.range.to)}`}
            {run.dry && '. Nothing was changed at Amazon.'}
          </span>
        )
      }
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {mayOn && (
            <Button
              variant="primary"
              busy={busy}
              onClick={() => {
                void act(
                  adsApi.switchRule(rule.id, true, rule.version),
                  'The rule could not be switched on',
                ).then((r) => {
                  if (r) onClose();
                });
              }}
            >
              Switch this rule on
            </Button>
          )}
        </>
      }
    >
      {q.isError ? (
        <Failed what="The run" retry={() => void q.refetch()} />
      ) : !q.data || !run ? (
        <div aria-busy className="h-48" />
      ) : run.state === 'running' ? (
        <p role="status" className="py-8 text-center text-ink-muted">
          Working out what the rule would change…
        </p>
      ) : run.stopped ? (
        <p className="py-6">{STOPPED[run.stopped]}</p>
      ) : (
        <>
          <p className="num mb-3 font-medium">{runText(run)}</p>
          {q.data.items.items.length === 0 ? (
            <EmptyState
              title="No item met the conditions"
              body="The rule would leave everything as it is. Loosen a condition or look at more days to see more."
            />
          ) : (
            <>
              <SimpleTable
                keyboardScroll
                label="Items of the run"
                className="border-y border-divider"
                head={[
                  { label: 'Item' },
                  { label: 'What changes' },
                  { label: 'From and to' },
                  { label: 'Why' },
                ]}
              >
                {q.data.items.items.map((i, n) => (
                  <Item key={`${i.label}-${String(n)}`} i={i} />
                ))}
              </SimpleTable>
              <Pager
                page={page}
                size={size}
                total={q.data.items.total}
                totalCapped={q.data.items.totalCapped}
                noun="items"
                onPage={setPage}
                onSize={(s) => {
                  setSize(s);
                  setPage(1);
                }}
              />
            </>
          )}
        </>
      )}
    </Dialog>
  );
}

function Item({ i }: { i: AdsRuleRunItem }) {
  const m = i.metrics;
  const state = i.state && CHANGE_STATE[i.state];
  return (
    <Tr>
      <Td className="min-w-48 py-2">
        <Stack value={targetText({ kind: 'auto', text: i.label })} sub={i.campaign.name} />
      </Td>
      <Td className="whitespace-nowrap">{ITEM_ACTION[i.action]}</Td>
      <Td className="min-w-40 py-2">
        {i.skipped ? (
          <span className="text-ink-muted">{SKIPPED[i.skipped]}</span>
        ) : (
          <>
            <FromTo from={i.old_value} to={i.new_value} />
            {i.capped && (
              <span className="block text-xs text-ink-muted">
                Made smaller by the rule’s limits
              </span>
            )}
            {state && i.state !== 'done' && (
              <span className="mt-0.5 block text-xs">
                <StatusLabel tone={state.tone}>{state.label}</StatusLabel>
                {i.problem && <span className="block text-ink-muted">{PROBLEM[i.problem]}</span>}
              </span>
            )}
          </>
        )}
      </Td>
      <Td className="min-w-52 py-2">
        <span className="num text-xs text-ink-muted">
          {m
            ? `Spend ${formatPence(m.spend_pence)}, sales ${formatPence(m.sales_pence)}, ACOS ${share(m.acos_bp)}, ${counted(m.clicks, 'click', 'clicks')}, ${counted(m.orders, 'order', 'orders')}`
            : 'By the day of the week'}
        </span>
      </Td>
    </Tr>
  );
}
