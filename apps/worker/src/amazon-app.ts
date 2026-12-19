/**
 * amazon.app-watch (T-1801: AMZ-2, AMZ-10): the Amazon app's own limits, daily, for platform
 * admins. Stateless and safe to repeat: each reminder is its own notice, raised once its day has
 * come (an open one is not raised again) and resolved when it no longer applies.
 *  - AMZ-10: the LWA client secret's reminders on days 150, 165 and 173 after it was set; setting
 *    a new one (promoting `next`) resolves them.
 *  - AMZ-2: authorisations at 20 of the 25 Amazon allows an unlisted app; resolved below 20.
 */
import {
  AMAZON_AUTH_LIMIT,
  AMAZON_AUTH_WARN_AT,
  AMAZON_SECRET_REMINDER_DAYS,
  type Notifier,
} from '@omnibridge/core';
import type { AmazonAppCount, AppSecretStore } from '@omnibridge/db';

const DAY_MS = 86_400_000;

export async function watchAmazonApp(deps: {
  secrets: Pick<AppSecretStore, 'setAt'>;
  count: Pick<AmazonAppCount, 'authorisationsUsed'>;
  notifier: Pick<Notifier, 'raisePlatform' | 'resolvePlatform'>;
  now: Date;
}): Promise<{ reminders: number; used: number }> {
  const setAt = await deps.secrets.setAt('amazon.lwa_client_secret', 'current');
  const age = setAt === undefined ? -1 : (deps.now.getTime() - setAt.getTime()) / DAY_MS;
  let reminders = 0;
  for (const day of AMAZON_SECRET_REMINDER_DAYS) {
    const record = { kind: 'amazon_lwa_secret', id: String(day) };
    if (age >= day) {
      reminders += 1;
      await deps.notifier.raisePlatform(null, {
        type: 'platform.amazon_secret_rotation',
        record,
        params: { day },
      });
    } else {
      await deps.notifier.resolvePlatform(null, 'platform.amazon_secret_rotation', record);
    }
  }
  const used = await deps.count.authorisationsUsed();
  const limit = { kind: 'amazon_app', id: String(AMAZON_AUTH_WARN_AT) };
  if (used >= AMAZON_AUTH_WARN_AT) {
    await deps.notifier.raisePlatform(null, {
      type: 'platform.amazon_auth_limit',
      record: limit,
      params: { used, limit: AMAZON_AUTH_LIMIT },
    });
  } else {
    await deps.notifier.resolvePlatform(null, 'platform.amazon_auth_limit', limit);
  }
  return { reminders, used };
}
