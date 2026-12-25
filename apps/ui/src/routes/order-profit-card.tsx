import { useQuery } from '@tanstack/react-query';
import { useAppState } from '../app/session.tsx';
import { Card, DetailRow } from '../components/Card.tsx';
import { Statement, type StatementLine } from '../components/Statement.tsx';
import { SignalLabel } from '../kit/Badge.tsx';
import { ErrorState } from '../kit/states.tsx';
import { formatPence } from '../lib/format.ts';
import { profitApi, type OrderProfit, type OrderProfitLine } from './sales-profit-api.ts';
import { counted } from './sales-profit-rules.ts';

/**
 * PRF-6, client change C4: what one order earned, ex VAT, VAT and inc VAT. It belongs to the
 * Sales & Profit tab: without it there is no card, and nothing is asked for.
 */
export function OrderProfitCard({ orderId }: { orderId: string }) {
  const { session, persona } = useAppState();
  const allowed = session?.tabs.includes('sales-profit') ?? false;
  const query = useQuery({
    // Under the order's own key: what refreshes the order refreshes its profit.
    queryKey: ['order', orderId, 'profit', persona],
    queryFn: () => profitApi.order(orderId),
    enabled: allowed,
  });
  if (!allowed) return null;
  return (
    <Card title="Profit">
      {query.isError ? (
        <ErrorState
          title="The profit could not load"
          body="The rest of the order is not affected."
          action={{ label: 'Try again', onClick: () => void query.refetch() }}
        />
      ) : query.data ? (
        <Figures p={query.data} />
      ) : (
        <div aria-busy className="h-64" />
      )}
    </Card>
  );
}

const values = (l: OrderProfitLine | null): Array<number | null> =>
  l === null ? [null, null, null] : [l.ex_vat_pence, l.vat_pence, l.inc_vat_pence];

/** Why a cost is not there, or is not all there. */
function notes({ signals: s, ...p }: OrderProfit) {
  const labels = counted(s.labels_without_cost, 'label has', 'labels have');
  const items = counted(s.lines_without_cogs, 'item has', 'items have');
  return {
    fees: p.channel_fees === null ? 'Not sent by the channel yet' : undefined,
    label:
      s.labels_without_cost > 0
        ? `${labels} no price in the cost table`
        : p.label_cost === null
          ? 'No label yet'
          : undefined,
    cogs:
      s.lines_without_cogs > 0
        ? `${items} no COGS`
        : p.cogs === null
          ? 'None on this order'
          : 'Snapshot from the day it sold',
  };
}

function Figures({ p }: { p: OrderProfit }) {
  const s = p.signals;
  const note = notes(p);
  const estimate = s.fees_estimated && (
    <SignalLabel signal="Estimate" title="The VAT in the fees was worked out here" />
  );
  const vat =
    s.vat_provisional && 'An unmapped item counts at the default VAT rate until it is mapped';
  const provisional = [p.channel_fees === null && 'The channel fees are not in it yet', vat]
    .filter((why) => why !== false)
    .join('. ');
  const line = (
    label: string,
    of: OrderProfitLine | null,
    under: string | undefined,
    signal?: StatementLine['signal'],
  ): StatementLine => ({
    label,
    values: values(of),
    ...(under === undefined ? {} : { note: under }),
    signal,
  });
  const net = formatPence(p.profit.vat_pence);
  return (
    <>
      <Statement
        label="Profit on this order"
        columns={['Ex VAT', 'VAT', 'Inc VAT']}
        lines={[
          line(
            'Sales',
            p.sales,
            'Paid by buyer, less refunds',
            vat && <SignalLabel signal="Provisional" title={vat} />,
          ),
          line('Channel fees', p.channel_fees, note.fees, estimate),
          line('Label cost', p.label_cost, note.label),
          line('Cost of goods', p.cogs, note.cogs),
          {
            label: 'Profit',
            kind: 'total',
            values: values(p.profit),
            signal: (
              <>
                {estimate}
                {provisional !== '' && <SignalLabel signal="Provisional" title={provisional} />}
              </>
            ),
          },
        ]}
      />
      {p.ad_spend_estimate && (
        <dl className="border-b border-divider px-5 py-1">
          <DetailRow
            label={
              <span className="flex flex-wrap items-center gap-2">
                Adverts
                <SignalLabel
                  signal="Allocated estimate"
                  title="This order's share of what the adverts for its SKUs cost that day"
                />
              </span>
            }
          >
            {/* A cost, whichever sign it comes with. */}
            <span className="num">{formatPence(-Math.abs(p.ad_spend_estimate.amount_pence))}</span>
          </DetailRow>
          <DetailRow label="Profit after adverts">
            <span className="num font-medium">
              {formatPence(p.ad_spend_estimate.profit_after_pence)}
            </span>
          </DetailRow>
        </dl>
      )}
      <div className="px-5 py-3 text-xs text-ink-muted">
        <p className="num font-medium text-ink">
          {p.margin_bp === null
            ? 'No margin: no sales are left after refunds'
            : `${String(Math.round(p.margin_bp / 100))}% of sales after VAT`}
        </p>
        {s.marketplace_vat && (
          <p className="mt-1">
            The marketplace accounts for the VAT on this sale, so its VAT here is £0.00.
          </p>
        )}
        <p className="mt-1">
          {`Profit is the ex VAT figure. Inc VAT is the cash before you settle VAT with HMRC; the difference is the net VAT of ${net}.`}
        </p>
      </div>
    </>
  );
}
