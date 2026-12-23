const codeOf = (err: unknown): string => {
  const code = (typeof err === 'object' && err !== null ? err : {}) as { code?: unknown };
  return typeof code.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code.code)
    ? code.code
    : 'error';
};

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
      authenticationFailed?: unknown;
    };
    const code = codeOf(err);
    super(`mailbox unavailable (${code})`);
    this.name = 'MailUnavailable';
    this.code = code;
    this.refused = e.authenticationFailed === true || code === 'EAUTH';
  }
}

/**
 * `later`: it never left, and may another time. `refused`: the mail server said no for good.
 * `unknown`: the connection went while the email was handed over, so it may have been sent.
 */
export type NotSent = 'later' | 'refused' | 'unknown';

/** An email that was not sent, or may not have been. A code only, as above. */
export class MailNotSent extends Error {
  readonly outcome: NotSent;
  readonly code: string;
  constructor(outcome: NotSent, err: unknown) {
    const code = codeOf(err);
    super(`email not sent: ${outcome} (${code})`);
    this.name = 'MailNotSent';
    this.outcome = outcome;
    this.code = code;
  }
}
