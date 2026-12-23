/** The words of the Amazon messages screens (CS-6). Pure, so tests read them. */
import type { ApiProblem, ApiReply, AmazonThread } from '../../auth/api.ts';
import { formatInt } from '../../lib/format.ts';

/** The contract's limits (AMAZON_REPLY_MAX, AMAZON_THREAD_MAX). */
export const AMAZON_REPLY_MAX = 4000;
export const AMAZON_THREAD_MAX = 200;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Under this much time left, the timer asks for attention. */
const SOON = 6 * HOUR;

const span = (ms: number): string => {
  if (ms < HOUR) return `${String(Math.max(1, Math.floor(ms / MINUTE)))} min`;
  const h = Math.floor(ms / HOUR);
  return h < 48 ? `${String(h)} h` : `${String(Math.floor(h / 24))} days`;
};

/** The 24-hour reply timer, counted from the server's `reply_due_at` and nothing else. */
export function replyTimer(
  dueAt: string,
  now: number,
): { text: string; tone: 'danger' | 'warning' | 'neutral' } {
  const left = Date.parse(dueAt) - now;
  if (left <= 0) return { text: `Reply ${span(-left)} late`, tone: 'danger' };
  return { text: `${span(left)} left to reply`, tone: left <= SOON ? 'warning' : 'neutral' };
}

/** What stands above the first message when the thread does not show every one. */
export function notShown(t: Pick<AmazonThread, 'messages' | 'older_deleted'>): string[] {
  const lines: string[] = [];
  if (t.older_deleted === true)
    lines.push('Older messages were deleted. A message is kept for 90 days at most.');
  if (t.messages.length >= AMAZON_THREAD_MAX)
    lines.push(`The newest ${formatInt(AMAZON_THREAD_MAX)} messages are shown.`);
  return lines;
}

export const leftOutText = (n: number): string =>
  n === 1
    ? '1 file was too large or over the limit for one message. Open it in Seller Central.'
    : `${formatInt(n)} files were too large or over the limit for one message. Open them in Seller Central.`;

const codeOf = (r: ApiReply<unknown>) => (r.body as ApiProblem | undefined)?.code;

/** A refusal about the text itself: it shows at the reply box, and the text stays. */
export const linkRefusal = (r: ApiReply<unknown>): string | undefined =>
  r.status === 422 && codeOf(r) === 'link_not_allowed'
    ? 'Take out the link. Amazon allows only links to your own website.'
    : undefined;

/** Why a reply was refused; the typed text always stays. */
export function amazonReplyRefusal(r: ApiReply<unknown>): string {
  if (r.status === 409)
    return 'Nothing was sent: this account is no longer connected, or the text was deleted.';
  if (r.status === 503)
    return 'Buyer messages cannot be reached right now, so nothing was sent. Your text is still here: try again in a minute.';
  if (r.status === 404)
    return 'This is no longer here, or belongs to a company you cannot see. Nothing was sent.';
  if (r.status === 403) return 'You do not have access to reply. Nothing was sent.';
  if (r.status === 400)
    return 'A reply is plain text only, within the limit shown. Nothing was sent.';
  return 'The reply could not be sent. Try again.';
}

/** Why a file did not download. */
export function fileRefusal(r: ApiReply<unknown> | undefined): string {
  if (r?.status === 409) return 'Still being checked for viruses. Try again in a minute.';
  if (r?.status === 404) return 'This file is no longer here.';
  if (r?.status === 503) return 'Buyer files cannot be reached right now. Try again in a minute.';
  return 'It could not be downloaded. Try again.';
}
