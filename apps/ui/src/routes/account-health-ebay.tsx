/**
 * MOCK-UP (T-0305, HLT-2): the eBay health page, in development only until its own task gives it
 * routes. It is a page of its own, so no eBay figure is ever beside an Amazon one (HLT-3, AT-22).
 */
import { useQuery } from '@tanstack/react-query';
import { useAppState } from '../app/session.tsx';
import { Card, SimpleTable, Td, Tr } from '../components/Card.tsx';
import { SignalLabel } from '../kit/Badge.tsx';
import { EmptyState } from '../kit/states.tsx';
import { formatDate } from '../lib/format.ts';
import { mockApi } from '../mocks/api.ts';
import type { EbayHealth } from '../mocks/health.ts';
import { AccountTitle, BandLabel, HealthFailed, HealthShell } from './health/parts.tsx';
import { dataAge } from './health/rules.ts';

export function EbayHealthPage() {
  return (
    <HealthShell>
      <EbayScreen />
    </HealthShell>
  );
}

function EbayScreen() {
  const { session, persona, companyId } = useAppState();
  const q = useQuery({
    queryKey: ['health-ebay', persona, companyId],
    queryFn: () => mockApi.ebayHealth(companyId),
    enabled: !!session,
  });
  if (q.isError) return <HealthFailed retry={() => void q.refetch()} />;
  if (!q.data) return <div aria-busy className="h-80" />;
  if (q.data.length === 0)
    return (
      <Card>
        <EmptyState
          title="No eBay accounts for this company"
          body="Connect an eBay account in Connections, or switch to Combined."
        />
      </Card>
    );
  return (
    <div className="flex flex-col gap-5">
      {q.data.map((h) => (
        <EbayCard key={h.channelAccountId} h={h} />
      ))}
    </div>
  );
}

function EbayCard({ h }: { h: EbayHealth }) {
  return (
    <Card
      title={<AccountTitle id={h.channelAccountId} />}
      aside={<span className="num text-xs text-ink-muted">{dataAge(h.updatedAt)}</span>}
    >
      <div className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-divider px-5 py-3.5 text-13">
        <span className="flex items-center gap-2">
          <span className="text-ink-muted">Seller level</span>
          <span className="font-semibold">{h.sellerLevel.current}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="text-ink-muted">Projected</span>
          <span className="font-medium">{h.sellerLevel.projected}</span>
        </span>
        <span className="num flex items-center gap-2">
          <span className="text-ink-muted">Next evaluation</span>
          {formatDate(h.evaluation.next)}
        </span>
        <SignalLabel signal="Native" title="eBay's own values; no composite score" />
      </div>
      <SimpleTable
        label="eBay metrics"
        head={[
          { label: 'Metric' },
          { label: 'Current', align: 'right' },
          { label: 'Projected', align: 'right' },
          { label: 'Threshold' },
        ]}
      >
        {h.metrics.map((m) => (
          <Tr key={m.key}>
            <Td className="font-medium">{m.label}</Td>
            <Td align="right">
              <span className="flex flex-col items-end">
                <span className="font-semibold">{m.current}</span>
                <BandLabel band={m.currentBand} />
              </span>
            </Td>
            <Td align="right">
              <span className="flex flex-col items-end">
                <span className="font-semibold">{m.projected}</span>
                <BandLabel band={m.projectedBand} />
              </span>
            </Td>
            <Td className="text-ink-muted">{m.threshold}</Td>
          </Tr>
        ))}
      </SimpleTable>
      <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
        Evaluation window: {h.evaluation.window}.
      </p>
    </Card>
  );
}
