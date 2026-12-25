/*
 * The dates of an Amazon authorisation and of the deletion that follows its end (AMZ-8, AMZ-12,
 * AMZ-13), and Amazon's cap on an unlisted app (AMZ-2). One place, used by web and worker.
 */
const DAY_MS = 86_400_000;

/** AMZ-2: seller authorisations Amazon allows an app that is not on the Appstore. */
export const AMAZON_AUTH_LIMIT = 25;
export const AMAZON_AUTH_WARN_AT = 20;

/** AMZ-12: admins are asked to re-authorise this many days after the last authorisation. */
export const AMAZON_REAUTHORISE_DAYS = 330;

/** AMZ-13, P-013: the account's data goes on day 10, with warnings on days 1, 5 and 9. */
export const AMAZON_DELETE_DAY = 10;
export const AMAZON_DELETE_WARNING_DAYS = [1, 5, 9] as const;

/** AMZ-10: the LWA client secret lasts 180 days; platform admins are reminded on these days. */
export const AMAZON_SECRET_DAYS = 180;
export const AMAZON_SECRET_REMINDER_DAYS = [150, 165, 173] as const;

/** eBay's signing key: platform admins are reminded this many days before its end, as above. */
export const EBAY_SIGNING_KEY_REMINDER_DAYS = [30, 15, 7] as const;

/** AMZ-11: an account with no successful call for this many days gets one keepalive call. */
export const AMAZON_KEEPALIVE_DAYS = 7;

/** Amazon's public ID of a seller, as it arrives on the consent return. */
export const SELLING_PARTNER_ID = /^[A-Z0-9]{8,32}$/;

/** AD-5, ADR-116 (13): Amazon ends an Ads consent after a year; admins are asked 30 days before. */
export const ADS_CONSENT_DAYS = 365;
export const ADS_CONSENT_WARNING_DAYS = 30;

const after = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

export const amazonReauthoriseBy = (authorisedAt: Date): Date =>
  after(authorisedAt, AMAZON_REAUTHORISE_DAYS);

export const adsConsentEndsAt = (authorisedAt: Date): Date => after(authorisedAt, ADS_CONSENT_DAYS);

export const adsConsentWarnAt = (authorisedAt: Date): Date =>
  after(authorisedAt, ADS_CONSENT_DAYS - ADS_CONSENT_WARNING_DAYS);

export const amazonDeleteAt = (startedAt: Date): Date => after(startedAt, AMAZON_DELETE_DAY);

export const amazonSecretExpiresAt = (setAt: Date): Date => after(setAt, AMAZON_SECRET_DAYS);

export const amazonSecretRemindersAt = (setAt: Date): Date[] =>
  AMAZON_SECRET_REMINDER_DAYS.map((d) => after(setAt, d));
