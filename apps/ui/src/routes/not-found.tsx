import { useNavigate } from '@tanstack/react-router';
import { EmptyState } from '../kit/states.tsx';

/** An address with no page: a mistyped link, or a screen that is not built yet (ADR-103). */
export function NotFoundPage() {
  const navigate = useNavigate();
  return (
    <div className="px-4 pt-6 lg:px-6">
      <EmptyState
        title="This page does not exist"
        body="The link may be old or mistyped. Pick a page from the menu."
        action={{
          label: 'Go to the first page',
          onClick: () => {
            void navigate({ to: '/' });
          },
        }}
      />
    </div>
  );
}
