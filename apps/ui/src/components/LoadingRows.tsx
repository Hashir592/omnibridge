import { Skeleton, useDelayed } from '../kit/Skeleton.tsx';

/** Grey rows the height of the real ones, so nothing moves when they arrive; none for a fast load. */
export function LoadingRows({ rows }: { rows: number }) {
  const late = useDelayed(true);
  return (
    <div aria-busy role="status">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="flex h-14 items-center gap-6 border-b border-divider px-5 last:border-0"
        >
          {late && (
            <>
              <span className="flex w-40 flex-col gap-2">
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-2.5 w-24" />
              </span>
              <Skeleton className="h-3 w-20" />
              <Skeleton className="ml-auto h-3 w-44" />
            </>
          )}
        </div>
      ))}
    </div>
  );
}
