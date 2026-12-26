import { Menu } from '@base-ui/react/menu';
import { useQueryClient } from '@tanstack/react-query';
import { TriangleAlert, Users } from 'lucide-react';
import { useState } from 'react';
import { ordersApi } from '../auth/api.ts';
import { Button } from '../kit/Button.tsx';
import { Dialog } from '../kit/Dialog.tsx';
import { Field } from '../kit/Field.tsx';
import { useToast } from '../kit/Toast.tsx';
import { cn } from '../lib/cn.ts';

/**
 * Where a list row sits in its same-buyer group, worked out from adjacent rows (ORD-9, C3.3).
 * The order list fills only the contract fields; the shipping desk mock-up also has the members'
 * refs and the warnings.
 */
export interface RowGroup {
  id: string;
  size: number;
  /** 0 for the first member shown; members are adjacent rows. */
  index: number;
  last: boolean;
  /** Members the current filters hide ("+1 related order not shown"). */
  hidden: number;
  warnings?: string[];
  memberRefs?: string[];
}

/**
 * Same-buyer groups (client change C3, ORD-9 and SHP-9). Members are adjacent rows joined by a
 * petrol rail and a thin bracket at the left edge; the first row carries the chip. No tinted
 * background: each row keeps its own checkbox, status and actions.
 */

/** The rail and bracket for one member row. Place it inside a positioned cell or list item. */
export function GroupRail({ group }: { group: RowGroup }) {
  const first = group.index === 0;
  const last = group.last;
  return (
    <span aria-hidden className="pointer-events-none">
      <span
        className={cn(
          'absolute left-0 w-1 bg-brand-600',
          first ? 'top-0' : '-top-px',
          last ? 'bottom-0' : '-bottom-px',
        )}
      />
      <span
        className={cn(
          'absolute left-[7px] w-[5px] border-l-[1.5px] border-brand-600',
          first ? 'top-[16px] rounded-tl-[3px] border-t-[1.5px]' : 'top-0',
          last ? 'bottom-[16px] rounded-bl-[3px] border-b-[1.5px]' : '-bottom-px',
        )}
      />
    </span>
  );
}

const menuItem =
  'flex h-8 cursor-default items-center gap-2 rounded-[6px] px-2 text-13 outline-none select-none data-[highlighted]:bg-hover';

/** The background of every member row, so a group reads as one block at a glance. */
export const GROUP_TONE = 'bg-brand-50';

/** "2 of 3" with the people icon on the rows after the first, so every member says it belongs. */
export function GroupPosition({ group }: { group: RowGroup }) {
  return (
    <span
      title="Same buyer"
      className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-none font-medium whitespace-nowrap text-brand-900"
    >
      <Users className="size-3" aria-hidden />
      <span className="sr-only">Same buyer, order </span>
      {group.index + 1} of {group.size}
    </span>
  );
}

/** "Same buyer · 3": opens the group's members, warnings and actions. */
export function GroupChip({
  group,
  onShipTogether,
  onNotSame,
  onShowGroup,
  showLabel = 'Show only this group',
}: {
  group: RowGroup;
  onShipTogether?: () => void;
  onNotSame: () => void;
  onShowGroup?: () => void;
  showLabel?: string;
}) {
  const warnings = group.warnings ?? [];
  const refs = group.memberRefs ?? [];
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={`Same buyer, ${String(group.size)} orders${warnings.length ? ', with warnings' : ''}. Open group actions`}
        className="inline-flex h-5 max-w-full shrink-0 items-center justify-center gap-0.5 rounded-full max-sm:px-0.5 max-sm:text-[10px] border border-brand-600/40 bg-card px-1 text-[11px] leading-none font-medium whitespace-nowrap text-brand-900 hover:bg-brand-50"
      >
        <Users className="size-3 shrink-0" aria-hidden />
        {warnings.length > 0 ? (
          <span className="max-sm:leading-3">
            Same <br className="sm:hidden" />
            buyer · {group.size}
          </span>
        ) : (
          <>Same buyer · {group.size}</>
        )}
        {warnings.length > 0 && (
          <TriangleAlert className="size-3 shrink-0 text-warning" aria-hidden />
        )}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" sideOffset={4} className="z-50">
          <Menu.Popup className="w-72 rounded-card border border-border bg-card p-1.5 text-13 shadow-pop outline-none">
            <div className="px-2 pt-1 pb-2">
              <p className="text-xs font-medium text-ink-muted">
                Same buyer and address on one channel account
              </p>
              {refs.length > 0 && (
                <ul className="mt-1">
                  {refs.map((r) => (
                    <li key={r} className="ref text-13">
                      {r}
                    </li>
                  ))}
                </ul>
              )}
              {warnings.length > 0 && (
                <ul className="mt-2 flex flex-col gap-1">
                  {warnings.map((w) => (
                    <li key={w} className="flex items-start gap-1.5 text-xs text-warning">
                      <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
                      <span className="text-ink">{w}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <Menu.Separator className="my-1 h-px bg-divider" />
            {onShipTogether && (
              <Menu.Item className={menuItem} onClick={onShipTogether}>
                Ship together…
              </Menu.Item>
            )}
            {onShowGroup && (
              <Menu.Item className={menuItem} onClick={onShowGroup}>
                {showLabel}
              </Menu.Item>
            )}
            <Menu.Item className={menuItem} onClick={onNotSame}>
              Not the same buyer…
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** The group's first warning and "+1 related order not shown", for the first row's Flags cell. */
export function GroupNotes({ group, onShowGroup }: { group: RowGroup; onShowGroup: () => void }) {
  if (group.index !== 0) return null;
  const warnings = group.warnings ?? [];
  const first = warnings[0];
  return (
    <>
      {first && (
        <span
          title={warnings.join('\n')}
          className="flex min-w-0 items-center gap-1 text-xs font-medium whitespace-nowrap text-warning"
        >
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">
            {first}
            {warnings.length > 1 ? ` (+${String(warnings.length - 1)})` : ''}
          </span>
        </span>
      )}
      {group.hidden > 0 && (
        <button
          onClick={onShowGroup}
          title="Show every order in this group"
          className="max-w-full truncate text-left text-xs font-medium text-brand-600 hover:underline"
        >
          +{group.hidden} related order{group.hidden === 1 ? '' : 's'} not shown
        </button>
      )}
    </>
  );
}

/** "Not the same buyer": dismisses the group for good, with a reason for the audit log. */
export function NotSameBuyerDialog({
  group,
  onOpenChange,
}: {
  group: Pick<RowGroup, 'id' | 'size' | 'memberRefs'>;
  onOpenChange: (open: boolean) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (reason.trim() === '') {
      setError('Say why these are different buyers');
      return;
    }
    setBusy(true);
    const r = await ordersApi.dismissGroup(group.id, reason.trim());
    setBusy(false);
    if (!r.ok) {
      setError('The group could not be dismissed. Try again.');
      return;
    }
    onOpenChange(false);
    void qc.invalidateQueries();
    toast({
      title: 'Group dismissed',
      description: 'These orders will not be grouped again. The reason is in the audit log.',
      tone: 'success',
    });
  };
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title="Not the same buyer?"
      description={`${group.memberRefs?.length ? group.memberRefs.join(', ') : `The ${String(group.size)} orders`} will be shown as separate orders and never grouped again.`}
      footer={
        <>
          <Button
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            Dismiss group
          </Button>
        </>
      }
    >
      <Field
        label="Reason"
        required
        error={error}
        hint="Kept in the audit log. Do not enter customer details."
      >
        <textarea
          aria-label="Reason"
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
          }}
          rows={3}
          className="w-full rounded-ctl border border-border bg-card px-3 py-2 text-13 shadow-card outline-none focus:border-brand-600"
        />
      </Field>
    </Dialog>
  );
}
