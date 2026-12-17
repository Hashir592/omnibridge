import { Navigate } from '@tanstack/react-router';
import { startItem } from '../app/nav.ts';
import { useAppState } from '../app/session.tsx';
import { EmptyState } from '../kit/states.tsx';

/**
 * `/` in production until Home is built (ADR-103): opens the first screen this user may see. A new
 * child has no tabs yet (PERM-6), so they are told what to do instead of seeing a blank page.
 */
export function StartPage() {
  const { session } = useAppState();
  if (!session) return <div aria-busy className="h-40" />;
  const start = startItem(session);
  if (start) return <Navigate to={start.path} replace />;
  return (
    <div className="px-4 pt-6 lg:px-6">
      <EmptyState
        title="You have no pages yet"
        body="Your admin chooses which tabs and companies you can see. Ask them to add what you need."
      />
    </div>
  );
}
