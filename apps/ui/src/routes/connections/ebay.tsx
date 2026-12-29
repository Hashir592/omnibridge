import { Loader, TriangleAlert } from 'lucide-react';
import type { Connection } from '../../auth/api.ts';
import { ebayChecking, ebaySignInText } from './rules.ts';

/**
 * ADR-123: one eBay shop is one account. Under an eBay card's details: that eBay is being asked which
 * shop signed in, or why the last sign-in was refused. `nameOf`: an account in the list by its ID.
 */
export function EbaySignInLine({
  c,
  nameOf,
}: {
  c: Connection;
  nameOf: (id: string) => string | undefined;
}) {
  const s = c.ebay_sign_in;
  if (!s) return null;
  if (s.state === 'checking') {
    return ebayChecking(c) ? (
      <p className="mx-5 mb-3 flex items-start gap-1.5 text-13 text-ink-muted" role="status">
        <Loader className="mt-0.5 size-4 shrink-0" aria-hidden />
        {ebaySignInText('checking')}
      </p>
    ) : null;
  }
  return (
    <p className="mx-5 mb-3 flex items-start gap-1.5 text-13 text-danger">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      {ebaySignInText(s.state, s.account_id === null ? undefined : nameOf(s.account_id))}
    </p>
  );
}
