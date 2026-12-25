/** Amazon Ads on Connections: the rules that need no server (T-0333). */
import type { Connection } from '../../auth/api.ts';
import type { AmazonAdsConnection } from '../advertising/api.ts';
import { amazonConnectError, type AmazonDeletion } from './rules.ts';

export interface ProfilePick {
  /** Amazon's profile ID. */
  id: string;
  on: boolean;
  /** The seller account it belongs to; null when it is not connected here. */
  account: string | null;
}

type Choice = AmazonAdsConnection['profiles'][number];

/** The profiles in use now that the new choice leaves out: their Ads data is deleted. */
export const removedProfiles = (before: Choice[], picks: ProfilePick[]): Choice[] =>
  before.filter((p) => p.picked && !picks.some((x) => x.id === p.amazon_profile_id && x.on));

/** Why Connect Amazon Ads did not start. */
export const adsConnectError = (status: number, code: string | undefined): string =>
  status === 409 && code === 'not_set_up'
    ? 'OmniBridge is not set up for Amazon Ads yet. Ask OmniBridge support.'
    : amazonConnectError(status, code);

export function profilesError(status: number, code: string | undefined): string {
  // It says nothing about where the profile is (AMZ-7's rule).
  if (code === 'already_connected')
    return 'One of these profiles is already connected to another company. Leave it out and save again.';
  if (status === 403) return 'You are no longer an admin of this workspace.';
  if (status === 404) return 'This Ads account is no longer here.';
  return 'The profiles could not be saved. Try again in a few minutes.';
}

/** The 10-day clock in plain words. After Disconnect nothing stops it; after a lost consent it can. */
export function adsDeletionText(d: AmazonDeletion, daysLeft: number): string {
  const when = daysLeft <= 0 ? 'today' : `in ${String(daysLeft)} day${daysLeft === 1 ? '' : 's'}`;
  return d.cause === 'revoked'
    ? `Amazon Ads access was withdrawn or ended. All data from this Ads account is deleted ${when}. Re-authorise before then to stop it.`
    : `The account was disconnected. All data from this Ads account is deleted ${when}. To use it again, connect Amazon Ads as a new account.`;
}

/** Re-authorise is offered before the consent ends and while a lost consent can still be saved. */
export function adsAuthoriseLabel(
  c: Pick<Connection, 'status'>,
  a: Pick<AmazonAdsConnection, 'deletion' | 'warn_at'> | undefined,
  now = new Date(),
): string | null {
  if (c.status === 'disconnected') return null;
  if (a?.deletion)
    return a.deletion.cause === 'revoked' && !a.deletion.deleted_at ? 'Re-authorise' : null;
  if (c.status === 'needs_reauth') return 'Re-authorise';
  return a && now.toISOString() >= a.warn_at ? 'Re-authorise' : null;
}
