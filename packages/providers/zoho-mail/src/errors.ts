/**
 * The mailbox could not be used. Only a short code is kept: an IMAP or SMTP error can quote an
 * address or a line of the email, and neither may reach a log (invariant 7).
 */
export class MailUnavailable extends Error {
  readonly code: string;
  /** Zoho refused the sign-in: trying again changes nothing until somebody looks at it. */
  readonly refused: boolean;

  constructor(err: unknown) {
    const e = (typeof err === 'object' && err !== null ? err : {}) as {
      code?: unknown;
      authenticationFailed?: unknown;
    };
    const code =
      typeof e.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(e.code) ? e.code : 'error';
    super(`mailbox unavailable (${code})`);
    this.name = 'MailUnavailable';
    this.code = code;
    this.refused = e.authenticationFailed === true || code === 'EAUTH';
  }
}
