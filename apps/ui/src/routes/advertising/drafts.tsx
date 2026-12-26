/**
 * New campaigns whose window was closed before they were done (AD-2). The server lists no drafts,
 * so their IDs are kept in memory until each is done; one that stops is offered again here.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LoaderCircle, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect } from 'react';
import { useAppState } from '../../app/session.tsx';
import { Button } from '../../kit/Button.tsx';
import { adsApi, AdsError } from './api.ts';

export function useOpenDrafts() {
  const qc = useQueryClient();
  const { persona } = useAppState();
  const { data: ids } = useQuery<string[]>({
    queryKey: ['open-ads-drafts', persona],
    queryFn: () => [],
    initialData: [],
    enabled: false,
    gcTime: Infinity,
  });
  const change = useCallback(
    (to: (old: string[]) => string[]) =>
      qc.setQueryData<string[]>(['open-ads-drafts', persona], (old) => to(old ?? [])),
    [qc, persona],
  );
  const keep = useCallback(
    (id: string) => {
      change((old) => (old.includes(id) ? old : [...old, id]));
    },
    [change],
  );
  const drop = useCallback(
    (id: string) => {
      change((old) => old.filter((x) => x !== id));
    },
    [change],
  );
  return { ids, keep, drop };
}

export function OpenDrafts({
  shown,
  onOpen,
}: {
  /** The one whose window is open. */
  shown: string | undefined;
  onOpen: (id: string) => void;
}) {
  const { ids, drop } = useOpenDrafts();
  const rows = ids.filter((id) => id !== shown);
  if (rows.length === 0) return null;
  return (
    <ul aria-label="New campaigns that are not done" className="mt-3 flex flex-col gap-1">
      {rows.map((id) => (
        <OpenDraft key={id} id={id} onOpen={onOpen} onOver={drop} />
      ))}
    </ul>
  );
}

function OpenDraft({
  id,
  onOpen,
  onOver,
}: {
  id: string;
  onOpen: (id: string) => void;
  onOver: (id: string) => void;
}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['ads', 'draft', id],
    queryFn: () => adsApi.draft(id),
    refetchInterval: (s) => (s.state.data?.state === 'making' ? 3_000 : false),
  });
  const d = q.data;
  const done = d?.state === 'done';
  const gone = q.error instanceof AdsError && q.error.status === 404;
  useEffect(() => {
    if (!done && !gone) return;
    if (done) void qc.invalidateQueries({ queryKey: ['ads', 'campaigns'] });
    onOver(id);
  }, [done, gone, id, onOver, qc]);
  if (!d || done || gone) return null;
  const stopped = d.state === 'stopped';
  return (
    <li className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-13">
      <span className="flex items-center gap-1.5" role="status">
        {stopped ? (
          <TriangleAlert className="size-4 shrink-0 text-danger" aria-hidden />
        ) : (
          <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden />
        )}
        {stopped
          ? `“${d.name}” stopped half way. It stays paused.`
          : `“${d.name}” is being made at Amazon.`}
      </span>
      <Button
        size="sm"
        onClick={() => {
          onOpen(id);
        }}
      >
        {stopped ? 'See why and go on' : 'See how far it is'}
      </Button>
    </li>
  );
}
