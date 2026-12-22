/** The Customer Service tab's frame and section links; each section has its own address. */
import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { isShown } from '../../app/nav.ts';
import {
  PageHeader,
  sectionLinkActiveClass,
  sectionLinkClass,
  sectionNavClass,
} from '../../components/Card.tsx';
import { TabGate } from '../../components/TabGate.tsx';
import { cn } from '../../lib/cn.ts';

/** Amazon and eBay feedback are separate sections, never one list (HLT-3, AT-22). */
function ServiceNav() {
  const here = useRouterState({
    select: (s) => ({
      path: s.location.pathname,
      section: (s.location.search as { section?: string }).section,
    }),
  });
  const link = (on: boolean) => ({
    'aria-current': on ? ('page' as const) : undefined,
    className: cn(sectionLinkClass, on && sectionLinkActiveClass),
  });
  const mock = (section?: string) =>
    link(here.path === '/customer-service' && here.section === section);
  return (
    <nav aria-label="Customer Service" className={sectionNavClass}>
      {isShown('service-messages') && (
        <>
          <Link to="/customer-service" {...mock()}>
            eBay messages
          </Link>
          <Link to="/customer-service" search={{ section: 'feedback' }} {...mock('feedback')}>
            eBay feedback
          </Link>
          <Link to="/customer-service" search={{ section: 'amazon' }} {...mock('amazon')}>
            Amazon messages
          </Link>
        </>
      )}
      <Link
        to="/customer-service/amazon-feedback"
        {...link(here.path === '/customer-service/amazon-feedback')}
      >
        Amazon feedback
      </Link>
      <Link
        to="/customer-service/review-requests"
        {...link(here.path === '/customer-service/review-requests')}
      >
        Amazon review requests
      </Link>
    </nav>
  );
}

/** `list`: the content is one table that fills the height. Otherwise the page scrolls. */
export function ServiceShell({ list, children }: { list?: boolean; children: ReactNode }) {
  const header = <PageHeader title="Customer Service" nav={<ServiceNav />} />;
  return (
    <TabGate tab="customer-service">
      {list ? (
        <div className="flex h-full flex-col px-4 py-2 lg:px-6">
          {header}
          {children}
        </div>
      ) : (
        <div className="h-full overflow-y-auto">
          <div className="px-4 pt-2 pb-12 lg:px-6">
            {header}
            <div className="mt-3 max-w-[1280px]">{children}</div>
          </div>
        </div>
      )}
    </TabGate>
  );
}
