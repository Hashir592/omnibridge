import { Link } from '@tanstack/react-router';
import { useAppState } from '../../app/session.tsx';
import type { AmazonFeedback, AmazonFeedbackSummary } from '../../auth/api.ts';
import { Stars } from '../../components/Stars.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { EmptyCell } from '../../kit/table/cells.tsx';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt } from '../../lib/format.ts';
import { PERIOD, dataAge, noComment, ratingOf, share } from './rules.ts';

export const SELLER_CENTRAL =
  'Reply or ask for removal in Seller Central. Amazon has no way to do either from here.';

const ROWS = [
  { key: 'positive', label: 'Positive (4 to 5 stars)' },
  { key: 'neutral', label: 'Neutral (3)' },
  { key: 'negative', label: 'Negative (1 to 2)' },
] as const;

/** The order as a link, or plain text when OmniBridge has no copy or the user has no Orders tab. */
export function OrderRef({ f }: { f: Pick<AmazonFeedback, 'order_id' | 'order_ref'> }) {
  const { session } = useAppState();
  return f.order_id !== null && session?.tabs.includes('orders') ? (
    <Link
      to="/orders/$orderId"
      params={{ orderId: f.order_id }}
      className="ref text-brand-600 hover:underline"
    >
      {f.order_ref}
    </Link>
  ) : (
    <span className="ref">{f.order_ref}</span>
  );
}

/** HLT-6, CS-4: the account's seller feedback. Display only. */
export function SellerFeedback({ f, accountId }: { f: AmazonFeedbackSummary; accountId: string }) {
  const { session } = useAppState();
  return (
    <section aria-label="Seller feedback" className="border-t border-border">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 pt-4">
        <h3 className="text-sm font-semibold">Seller feedback</h3>
        {f.updated_at !== null && (
          <span className="num text-xs text-ink-muted">{dataAge(f.updated_at)}</span>
        )}
        {f.updated_at !== null && session?.tabs.includes('customer-service') && (
          <Link
            to="/customer-service/amazon-feedback"
            search={{ account: accountId }}
            className="ml-auto text-13 font-medium text-brand-600 hover:underline"
          >
            View all
          </Link>
        )}
      </div>
      {f.updated_at === null ? (
        <p className="px-5 pt-1.5 pb-5 text-13 text-ink-muted">
          The first feedback report is on its way. Ratings from the last 12 months appear here once
          it is in.
        </p>
      ) : (
        <Summary f={f} />
      )}
    </section>
  );
}

function Summary({ f }: { f: AmazonFeedbackSummary }) {
  return (
    <>
      <div className="grid gap-x-8 gap-y-4 px-5 pt-3 pb-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <div>
          {f.average_12m === null ? (
            // Unknown, not zero: Amazon's report documents 1 to 3 stars only (PS-046).
            <>
              <p className="num text-13">
                <span className="font-semibold">
                  {f.count_12m === 0 ? 'None' : formatInt(f.count_12m)} neutral or negative
                </span>
                <span className="text-ink-muted"> over 12 months</span>
              </p>
              <p className="mt-1 text-xs text-ink-muted">
                Amazon&apos;s report leaves out 4 and 5 star ratings. See the full star rating in
                Seller Central.
              </p>
            </>
          ) : (
            <>
              <Stars value={f.average_12m} size="lg" />
              <p className="num mt-1.5 text-13">
                <span className="font-semibold">{f.average_12m.toFixed(1)} out of 5</span>
                <span className="text-ink-muted"> over 12 months</span>
              </p>
              <p className="num text-xs text-ink-muted">
                Based on {formatInt(f.count_12m)} {f.count_12m === 1 ? 'rating' : 'ratings'}
              </p>
            </>
          )}
        </div>
        <table aria-label="Feedback by period" className="w-full border-collapse text-13">
          <thead>
            <tr className="text-xs text-ink-muted">
              <th scope="col" className="pb-1.5 text-left font-medium">
                Rating
              </th>
              {f.periods.map((p) => (
                <th key={p.period} scope="col" className="pb-1.5 text-right font-medium">
                  {PERIOD[p.period]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((r) => (
              <tr key={r.key} className="border-t border-divider">
                <th scope="row" className="py-1.5 text-left font-normal">
                  {r.label}
                </th>
                {f.periods.map((p) => {
                  const n = p[r.key];
                  if (n === null)
                    return (
                      <td key={p.period} className="py-1.5 text-right">
                        <EmptyCell label="Not in Amazon’s report" />
                      </td>
                    );
                  // No share of a total that is not known.
                  const pct =
                    p.positive === null ? undefined : share(n, p.positive + p.neutral + p.negative);
                  return (
                    <td key={p.period} className="num py-1.5 text-right">
                      {formatInt(n)}
                      {pct !== undefined && (
                        <span className="inline-block w-12 text-ink-muted">{pct}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {f.recent.length > 0 && (
        <ul aria-label="Newest feedback" className="border-t border-divider">
          {f.recent.map((c) => (
            <li
              key={c.id}
              className="flex items-start gap-x-4 gap-y-1.5 border-b border-divider px-5 py-2.5 text-13 last:border-0 max-md:flex-wrap max-md:justify-between"
            >
              <span className="flex w-28 shrink-0 flex-col gap-1">
                <Stars value={c.stars} />
                <RatingMark stars={c.stars} />
              </span>
              {c.comment === null ? (
                <span className="min-w-0 flex-1 text-ink-muted max-md:order-last max-md:basis-full">
                  {noComment(c)}
                </span>
              ) : (
                <span className="min-w-0 flex-1 break-words max-md:order-last max-md:basis-full">
                  {c.comment}
                </span>
              )}
              <span className="num shrink-0 text-right text-xs text-ink-muted">
                {formatUkDate(c.left_on)}
                <span className="block">
                  <OrderRef f={c} />
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">{SELLER_CENTRAL}</p>
    </>
  );
}

/** Marks what needs a look: neutral and negative. Positive has its stars alone. */
export function RatingMark({ stars }: { stars: number }) {
  const rating = ratingOf(stars);
  if (rating === 'positive') return null;
  return rating === 'neutral' ? (
    <StatusLabel tone="warning">Neutral</StatusLabel>
  ) : (
    <StatusLabel tone="danger">Negative</StatusLabel>
  );
}
