/** The Customer Service tab's frame and section links; each section has its own address. */
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { isShown } from '../../app/nav.ts';
import {
  PageHeader,
  sectionLinkActiveClass,
  sectionLinkClass,
  sectionNavClass,
} from '../../components/Card.tsx';
import { TabGate } from '../../components/TabGate.tsx';

/** Amazon and eBay are separate sections, never one list (HLT-3, AT-22). */
function ServiceNav() {
  const link = {
    className: sectionLinkClass,
    activeOptions: { exact: true, includeSearch: false },
    activeProps: { className: sectionLinkActiveClass, 'aria-current': 'page' as const },
  };
  return (
    <nav aria-label="Customer Service" className={sectionNavClass}>
      <Link to="/customer-service" {...link}>
        eBay messages
      </Link>
      <Link to="/customer-service/ebay-feedback" {...link}>
        eBay feedback
      </Link>
      {isShown('service-amazon-messages') && (
        <Link to="/customer-service/amazon-messages" {...link}>
          Amazon messages
        </Link>
      )}
      <Link to="/customer-service/amazon-feedback" {...link}>
        Amazon feedback
      </Link>
      <Link to="/customer-service/review-requests" {...link}>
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
