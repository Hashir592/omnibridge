/** Pieces the Account Health screens share. Amazon and eBay each have their own page (HLT-3). */
import { Link } from '@tanstack/react-router';
import { CircleCheck, OctagonAlert, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAppState } from '../../app/session.tsx';
import type { AmazonHealthBand } from '../../auth/api.ts';
import {
  Card,
  PageHeader,
  sectionLinkActiveClass,
  sectionLinkClass,
  SectionLinks,
} from '../../components/Card.tsx';
import { CompanySwatch } from '../../components/badges.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { StatusLabel, type StatusTone } from '../../kit/Badge.tsx';
import { ErrorState } from '../../kit/states.tsx';

export const BAND: Record<
  AmazonHealthBand,
  { label: string; tone: StatusTone; icon: LucideIcon; dot: string }
> = {
  good: { label: 'Good', tone: 'success', icon: CircleCheck, dot: 'bg-success' },
  at_risk: { label: 'At risk', tone: 'warning', icon: TriangleAlert, dot: 'bg-warning' },
  critical: { label: 'Critical', tone: 'danger', icon: OctagonAlert, dot: 'bg-danger' },
};

export function BandLabel({ band, label }: { band: AmazonHealthBand; label?: string }) {
  const b = BAND[band];
  return (
    <StatusLabel tone={b.tone} icon={b.icon}>
      {label ?? b.label}
    </StatusLabel>
  );
}

/** Company colour, account name, and the company's name in grey. */
export function AccountTitle({ id }: { id: string }) {
  const { session, company } = useAppState();
  const account = session?.channelAccounts.find((a) => a.id === id);
  const owner = account && company(account.companyId);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
      {owner && <CompanySwatch company={owner} />}
      <span className="truncate">{account?.name ?? 'Account'}</span>
      {owner && (
        <span className="truncate text-13 font-normal text-ink-muted">{owner.tradingName}</span>
      )}
    </span>
  );
}

export function HealthShell({
  actions,
  children,
  filtered,
}: {
  actions?: ReactNode;
  children: ReactNode;
  filtered?: '/account-health' | '/account-health/ebay' | undefined;
}) {
  const link = {
    className: sectionLinkClass,
    activeOptions: { exact: true },
    activeProps: { className: sectionLinkActiveClass, 'aria-current': 'page' as const },
  };
  return (
    <TabGate tab="account-health">
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-[1280px] px-4 pt-2 pb-12 lg:px-6">
          <PageHeader
            title="Account Health"
            nav={
              <SectionLinks label="Account Health">
                <Link to="/account-health" {...link}>
                  Amazon
                </Link>
                <Link to="/account-health/ebay" {...link}>
                  eBay
                </Link>
              </SectionLinks>
            }
            actions={actions}
          />
          {filtered && (
            <div className="mt-2 flex items-center gap-3 text-13">
              <span>Amber or red accounts</span>
              <Link
                to={filtered}
                search={{}}
                className="inline-flex min-h-10 items-center text-brand-600 hover:underline"
              >
                Clear filter
              </Link>
            </div>
          )}
          <div className="mt-3 [&_header]:flex-wrap [&_header>*]:min-w-0 [&_header_.truncate]:whitespace-normal">
            {children}
          </div>
        </div>
      </div>
    </TabGate>
  );
}

export function HealthFailed({ retry }: { retry: () => void }) {
  return (
    <Card>
      <ErrorState
        title="Health figures could not load"
        body="The server did not answer. Try again in a few minutes."
        action={{ label: 'Try again', onClick: retry }}
      />
    </Card>
  );
}
