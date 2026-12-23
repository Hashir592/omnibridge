/** The words of the eBay messages and feedback screens (CS-1 to CS-3). Pure, so tests read them. */
import type { ApiReply, EbayConversation } from '../../auth/api.ts';
import { formatInt } from '../../lib/format.ts';

/** eBay's limits, as the contract has them (EBAY_MESSAGE_MAX, EBAY_FEEDBACK_REPLY_MAX). */
export const MESSAGE_MAX = 2000;
export const FEEDBACK_REPLY_MAX = 500;
export const TEMPLATE_NAME_MAX = 60;
export const TEMPLATES_MAX = 50;

/** What a conversation is about. eBay's own title can name the buyer, so it is never shown. */
export function aboutOf(c: Pick<EbayConversation, 'listing'>): string {
  if (!c.listing) return 'No listing';
  return c.listing.title ?? `eBay item ${c.listing.item_id}`;
}

export const filesText = (n: number): string =>
  `${formatInt(n)} ${n === 1 ? 'file' : 'files'}, open on eBay`;

/** The server trims a text before it counts it, so spaces around it are free. */
export const lengthOf = (text: string): number => text.trim().length;

export function textError(text: string, max: number, empty: string): string | undefined {
  const n = lengthOf(text);
  if (n === 0) return empty;
  return n > max ? `Too long by ${formatInt(n - max)} characters.` : undefined;
}

/** A saved reply goes under what is already written, never over it. */
export const withTemplate = (text: string, template: string): string =>
  text.trim() === '' ? template : `${text.trimEnd()}\n\n${template}`;

/** Why a message or feedback reply was refused; the typed text always stays. */
export function replyRefusal(r: ApiReply<unknown>): string {
  if (r.status === 503)
    return 'Buyer messages cannot be reached right now, so nothing was sent. Your text is still here: try again in a minute.';
  if (r.status === 404)
    return 'This is no longer here, or belongs to a company you cannot see. Nothing was sent.';
  if (r.status === 403) return 'You do not have access to reply. Nothing was sent.';
  if (r.status === 400)
    return 'eBay takes plain text only, within the limit shown. Nothing was sent.';
  // DP-8: only a public reply is refused for this.
  if (r.status === 422)
    return 'This reply is public on eBay for good. Take out the email address, phone number or other long number, then send it again.';
  return 'The reply could not be sent. Try again.';
}

/** The notice for a reply that failed after its form was closed, so its text is gone from the screen. */
export const lateReply = (r: ApiReply<unknown> | undefined) => ({
  title: r === undefined ? 'The reply may not have been sent' : 'The reply was not sent',
  description:
    r === undefined
      ? 'The server did not answer. Open it again to see whether your reply is there.'
      : 'Open it again to see why, and write the reply again if it is still needed.',
  tone: 'error' as const,
});

/** What stands in for a comment: the buyer left only a rating, or it was deleted for good (ADR-109). */
export const noComment = (f: { comment_removed: boolean }): string =>
  f.comment_removed ? 'Comment removed' : 'No comment to show';
