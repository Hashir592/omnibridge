import { createHash, randomBytes } from 'node:crypto';
import { pgCode, SIGNUP_LINK_MS, type SignupMails } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { isPlainAddress, renderSignupLink } from '@omnibridge/mail';
import type { MailSender } from './auth-mail.ts';

/** The most links one run mails; the rest go a minute later. */
const BATCH = 20;

/**
 * auth.signup-mails (TEN-8): makes each link here, just before sending, and stores only the token's
 * SHA-256, as for an invite. A retry makes a new link (the old one stops working). One mail that
 * fails never keeps the others back; the run still fails at the end, so the job is retried. Logs
 * carry counts and codes only: never an address, a token, or the mail server's own words, which may repeat
 * the address.
 */
export async function sendSignupLinks(deps: {
  signups: Pick<SignupMails, 'due' | 'link' | 'mailed'>;
  mailer: MailSender;
  appOrigin: string;
  logger: Logger;
  now?: () => Date;
}): Promise<number> {
  const now = deps.now ?? (() => new Date());
  let sent = 0;
  let failed = 0;
  for (const email of await deps.signups.due(now(), BATCH)) {
    try {
      const token = randomBytes(32).toString('base64url');
      const tokenHash = createHash('sha256').update(token).digest();
      // Nothing waits any more: the link was used, or sign-up was turned off meanwhile.
      if (!(await deps.signups.link(email, tokenHash, now()))) continue;
      if (isPlainAddress(email)) {
        await deps.mailer.send(
          email,
          renderSignupLink({
            link: new URL(`/signup/${token}`, deps.appOrigin).href,
            appOrigin: deps.appOrigin,
            validForMs: SIGNUP_LINK_MS,
          }),
        );
        sent += 1;
      } else {
        deps.logger.warn(
          { event: 'auth.mail_skipped' },
          'sign-up address is not plain: mail not sent',
        );
      }
      // Marked either way, so an address that can never be sent to is not looked at every minute.
      await deps.signups.mailed(email, tokenHash);
    } catch (err) {
      failed += 1;
      const errorCode = pgCode(err) ?? (err instanceof Error ? err.name : 'unknown');
      deps.logger.warn({ event: 'auth.signup_mail_failed', errorCode }, 'sign-up mail failed');
    }
  }
  if (failed > 0) throw new Error(`${String(failed)} sign-up mails failed, ${String(sent)} sent`);
  return sent;
}
