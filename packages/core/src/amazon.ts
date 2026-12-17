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

/** Amazon's public ID of a seller, as it arrives on the consent return. */
export const SELLING_PARTNER_ID = /^[A-Z0-9]{8,32}$/;

const after = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

export const amazonReauthoriseBy = (authorisedAt: Date): Date =>
  after(authorisedAt, AMAZON_REAUTHORISE_DAYS);

export const amazonDeleteAt = (startedAt: Date): Date => after(startedAt, AMAZON_DELETE_DAY);
