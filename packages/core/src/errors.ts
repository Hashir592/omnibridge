/**
 * Stable error codes for RFC 9457 problem responses. Clients branch on `code`, never on text, so
 * a code is never renamed or reused; add new ones at the end of the list.
 */
export const ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'conflict',
  'precondition_failed',
  'payload_too_large',
  'unsupported_media_type',
  'rate_limited',
  'internal_error',
  'service_unavailable',
  // A-001 (ADR-069): a search matched more than one answer holds; narrow it and search again.
  'too_many_matches',
  // C7.2 (T-0901): the record changed while the user was editing; read it again and review.
  'version_conflict',
  // ADR-088 (M12): a website cancel of an order that has already shipped changes nothing.
  'order_shipped',
  // ADR-089 (M12): a label whose tracking has been sent to the channel cannot be voided.
  'tracking_sent',
  // C3.4 (M12): a Ship together member changed after the dialog opened; nothing was bought.
  'order_changed',
  // EXP-4 (M16): booking or moving an expense to another company needs a typed reason.
  'reason_required',
  // IMP-3 (M16): an import with an invalid kept row saves nothing.
  'import_has_errors',
  // EXP-6 (M16): the file is still being scanned, or was refused by the scan.
  'file_not_ready',
  // AMZ-2 (M18): all of Amazon's authorisations for the app are used.
  'amazon_auth_limit',
  // CS-6 (M18): a reply to an Amazon buyer holds a link that Amazon does not allow.
  'link_not_allowed',
  // VQ-3 (M17): the date is in a VAT period that is filed, so nothing in it changes.
  'period_filed',
  // VQ-3 (M17): the figures changed after the admin saw them, so the period is not filed.
  'figures_changed',
  // XP-2 (M17): a line of the Xero journals has no account code yet.
  'account_codes_missing',
  // EBAY-1, AMZ-2 (M18): OmniBridge's own keys for this channel are not saved yet.
  'not_set_up',
  // ADS-2 (M19): this Ads profile belongs to a company already, here or in another workspace.
  'already_connected',
  // ADS-2 (M19): the change deletes data at once; ask the user first, then send it confirmed.
  'confirmation_required',
  // AD-2 (M19): one of the edits cannot be sent, so none was; the preview says which and why.
  'edit_refused',
  // ADS-5 (M19): this company's advertising figures come from Amazon, so no file is taken.
  'ads_connected',
  // AD-3 (M19): only the version of an advertising rule that was tried can be switched on.
  'dry_run_needed',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorInit {
  status: number;
  code: ErrorCode;
  /** Shown to the user. Never put buyer PII, secrets or internal details here. */
  detail?: string;
  /** With `validation_failed`: one entry per field the caller must change. */
  errors?: readonly ApiFieldError[];
  /** With `rate_limited`: seconds until a retry can work, sent as `Retry-After`. */
  retryAfterSeconds?: number;
}

export interface ApiFieldError {
  location: 'params' | 'query' | 'body' | 'headers';
  path: string;
  message: string;
}

/** Throw from a route handler to answer with a problem+json response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly detail: string | undefined;
  readonly errors: readonly ApiFieldError[] | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor({ status, code, detail, errors, retryAfterSeconds }: ApiErrorInit) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(`ApiError status must be 400-599, got ${String(status)}`);
    }
    super(detail ?? code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.errors = errors;
    this.retryAfterSeconds =
      retryAfterSeconds === undefined ? undefined : Math.max(1, Math.ceil(retryAfterSeconds));
  }
}
