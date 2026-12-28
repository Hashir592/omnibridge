import { useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useAppState } from '../app/session.tsx';
import { EmptyState } from '../kit/states.tsx';
import { Card, PageHeader } from './Card.tsx';

/** Inside the tab permission check. Adding a company refreshes this same session. */
export function CompanyRequired({ title, children }: { title: string; children: ReactNode }) {
  const { session } = useAppState();
  const navigate = useNavigate();
  if (!session || session.companies.length > 0) return children;
  const admin = session.user.isAdmin;
  return (
    <div className="h-full overflow-y-auto px-4 py-2 lg:px-6">
      <PageHeader title={title} />
      <Card className="mt-3">
        <EmptyState
          title={admin ? 'No companies yet' : 'No company access'}
          body={
            admin
              ? 'Add your first company in Settings to get started.'
              : 'An admin needs to add a company or give you access to one.'
          }
          action={
            admin
              ? {
                  label: 'Go to Companies',
                  onClick: () =>
                    void navigate({ to: '/settings', search: { section: 'companies' } }),
                }
              : undefined
          }
        />
      </Card>
    </div>
  );
}
