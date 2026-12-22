/**
 * The company form's rules (TEN-2), shared by the platform console (Add company) and Settings.
 * They mirror NewCompanySchema in the contract, which the server checks again; errors are keyed by
 * the contract's field path, so an answer from the server lands on the same field.
 */
import type {
  ApiProblem,
  ApiReply,
  CompanyDetail,
  CompanyEdit,
  CompanyRecord,
  NewCompany,
} from '../auth/api.ts';

export type VatPeriod = CompanyRecord['vat_period'];

export const VAT_PERIOD: Record<VatPeriod, string> = {
  stagger_1: 'Quarters end Mar, Jun, Sep, Dec',
  stagger_2: 'Quarters end Jan, Apr, Jul, Oct',
  stagger_3: 'Quarters end Feb, May, Aug, Nov',
  monthly: 'Monthly',
};

/** The badge swatches (docs/design/README.md, co-teal to co-slate): never the accent or a status. */
export const BADGE_COLOURS = [
  { value: '#4B5BB0', label: 'Indigo' },
  { value: '#2F7F7A', label: 'Teal' },
  { value: '#7357B0', label: 'Violet' },
  { value: '#2A7F9E', label: 'Cyan' },
  { value: '#A3477F', label: 'Magenta' },
  { value: '#7A7A2E', label: 'Olive' },
  { value: '#8A5A3C', label: 'Brown' },
  { value: '#5F6B7D', label: 'Slate' },
] as const;

const COUNTRY_CODES =
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW';

/** Every ISO 3166-1 country by its English name, the United Kingdom first. */
export const COUNTRIES: Array<{ value: string; label: string }> = (() => {
  const names = new Intl.DisplayNames('en-GB', { type: 'region' });
  const all = COUNTRY_CODES.split(' ')
    .filter((c) => c !== 'GB')
    .map((value) => ({ value, label: names.of(value) ?? value }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en-GB'));
  return [{ value: 'GB', label: 'United Kingdom' }, ...all];
})();

export interface CompanyDraft {
  legalName: string;
  tradingName: string;
  companyNumber: string;
  vatNumber: string;
  line1: string;
  line2: string;
  city: string;
  postcode: string;
  /** Empty while someone clears the box to look for another one. */
  country: string;
  colour: string;
  vatPeriod: VatPeriod;
  /** Undefined until someone sets it: the server then gives a first company both roles (TEN-2). */
  purchasing: boolean | undefined;
  fulfilment: boolean | undefined;
}

/** An empty form, with the first badge colour not used yet. */
export function emptyCompany(usedColours: readonly string[] = []): CompanyDraft {
  const free = BADGE_COLOURS.find((c) => !usedColours.includes(c.value)) ?? BADGE_COLOURS[0];
  return {
    legalName: '',
    tradingName: '',
    companyNumber: '',
    vatNumber: '',
    line1: '',
    line2: '',
    city: '',
    postcode: '',
    country: 'GB',
    colour: free.value,
    vatPeriod: 'stagger_1',
    purchasing: undefined,
    fulfilment: undefined,
  };
}

/** The form filled with a company as it is stored. */
export function draftOf(c: CompanyDetail): CompanyDraft {
  const a = c.registered_address;
  return {
    legalName: c.legal_name,
    tradingName: c.trading_name,
    companyNumber: c.company_number ?? '',
    vatNumber: c.vat_number ?? '',
    line1: a.line1,
    line2: a.line2 ?? '',
    city: a.city,
    postcode: a.postcode,
    country: a.country ?? 'GB',
    colour: c.badge_colour.toUpperCase(),
    vatPeriod: c.vat_period,
    purchasing: c.is_purchasing_company,
    fulfilment: c.is_fulfilment_provider,
  };
}

export type CompanyErrors = Partial<Record<string, string>>;

const compact = (s: string) => s.replace(/\s/g, '').toUpperCase();

type Checked<T> = { ok: true; body: T } | { ok: false; errors: CompanyErrors };

/** What an edit sends (TEN-2), or what is wrong with each field: never the VAT period or a role. */
export function companyEdit(d: CompanyDraft): Checked<CompanyEdit> {
  const errors: CompanyErrors = {};
  const need = (path: string, value: string, message: string) => {
    const v = value.trim();
    if (v === '') errors[path] = message;
    return v;
  };
  const legal_name = need('legal_name', d.legalName, 'Enter the legal name.');
  const trading_name = need('trading_name', d.tradingName, 'Enter the trading name.');

  const company_number = compact(d.companyNumber) || null;
  if (company_number !== null && !/^[A-Z0-9]{8}$/.test(company_number))
    errors.company_number = 'It has 8 characters. Include any zeros at the start.';

  const vat = compact(d.vatNumber);
  const vat_number = vat === '' ? null : /^\d/.test(vat) ? `GB${vat}` : vat;
  if (vat_number !== null && !/^GB(\d{9}|\d{12})$/.test(vat_number))
    errors.vat_number = 'It has GB and then 9 or 12 digits.';

  const line1 = need('registered_address.line1', d.line1, 'Enter the first line of the address.');
  const city = need('registered_address.city', d.city, 'Enter the town or city.');
  const postcode = need('registered_address.postcode', d.postcode, 'Enter the postcode.');
  if (postcode !== '' && (postcode.length < 2 || postcode.length > 10))
    errors['registered_address.postcode'] = 'It has 2 to 10 characters.';
  const country = need('registered_address.country', d.country, 'Choose the country.');

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const line2 = d.line2.trim();
  return {
    ok: true,
    body: {
      legal_name,
      trading_name,
      company_number,
      vat_number,
      registered_address: {
        line1,
        ...(line2 === '' ? {} : { line2 }),
        city,
        postcode: postcode.toUpperCase(),
        country,
      },
      badge_colour: d.colour,
    },
  };
}

/** What a new company sends: the same fields, with its VAT quarters and any role someone set. */
export function companyBody(d: CompanyDraft): Checked<NewCompany> {
  const r = companyEdit(d);
  if (!r.ok) return r;
  return {
    ok: true,
    body: {
      ...r.body,
      vat_period: d.vatPeriod,
      ...(d.purchasing === undefined ? {} : { is_purchasing_company: d.purchasing }),
      ...(d.fulfilment === undefined ? {} : { is_fulfilment_provider: d.fulfilment }),
    },
  };
}

/** The fields of the company form that can show a message under them. */
export const COMPANY_ERROR_FIELDS = [
  'legal_name',
  'trading_name',
  'company_number',
  'vat_number',
  'registered_address.line1',
  'registered_address.line2',
  'registered_address.city',
  'registered_address.postcode',
  'registered_address.country',
] as const;

/**
 * The fields a 400 names, of those the form can show; none means the caller must say something
 * itself. The server's own wording is for developers, so it is not shown.
 */
export function serverErrors(reply: ApiReply<unknown>, shown: readonly string[]): CompanyErrors {
  if (reply.status !== 400) return {};
  const out: CompanyErrors = {};
  for (const e of (reply.body as ApiProblem | undefined)?.errors ?? [])
    if (shown.includes(e.path)) out[e.path] = 'Check this value.';
  return out;
}
