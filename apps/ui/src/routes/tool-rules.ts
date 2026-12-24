import type { ApiProblem, ApiReply, ToolPerson } from '../auth/api.ts';

/** The limits of the T-1401 contract. */
export const TITLE_MAX = 200;
export const DETAILS_MAX = 2_000;
export const NOTE_MAX = 20_000;

/** The error under a field whose text is too long, or undefined. */
export function tooLong(text: string, max: number): string | undefined {
  const n = text.trim().length;
  return n > max
    ? `At most ${max.toLocaleString('en-GB')} characters; this has ${n.toLocaleString('en-GB')}.`
    : undefined;
}

/** Somebody who has left the workspace has no name. */
export const personName = (p: ToolPerson): string => p.name ?? 'Former user';

/** What the user reads when a reminder or a note was not saved. */
export function refusal(r: ApiReply<unknown>, what: 'reminder' | 'note'): string {
  const problem = r.body as ApiProblem | undefined;
  if (r.status === 409 && problem?.code === 'version_conflict') {
    return what === 'note'
      ? 'This note was changed since you opened it, so nothing was saved. Copy your text, then load the latest version.'
      : 'Somebody changed this reminder since you opened it, so nothing was saved. Close it and look again.';
  }
  if (r.status === 409) return 'This reminder is already done.';
  if (r.status === 403) return `Only the person who made this ${what} can do that.`;
  if (r.status === 404) return problem?.detail ?? `This ${what} is no longer there.`;
  return 'The change could not be saved. Try again.';
}
