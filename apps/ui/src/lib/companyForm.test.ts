import { describe, expect, it } from 'vitest';
import {
  BADGE_COLOURS,
  companyBody,
  companyEdit,
  COMPANY_ERROR_FIELDS,
  COUNTRIES,
  draftOf,
  emptyCompany,
  serverErrors,
  type CompanyDraft,
} from './companyForm.ts';

const draft = (over: Partial<CompanyDraft> = {}): CompanyDraft => ({
  ...emptyCompany(),
  legalName: 'Example One Ltd',
  tradingName: 'Example One',
  line1: '1 Example Street',
  city: 'Leeds',
  postcode: 'ls1 1aa',
  ...over,
});
const errorsOf = (over: Partial<CompanyDraft>) => {
  const r = companyBody(draft(over));
  return r.ok ? {} : r.errors;
};
const bodyOf = (over: Partial<CompanyDraft> = {}) => {
  const r = companyBody(draft(over));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.body;
};

describe('the company form (TEN-2)', () => {
  it('[TEN-2] sends the required fields, trimmed, and leaves the optional ones empty', () => {
    expect(bodyOf({ legalName: '  Example One Ltd ' })).toEqual({
      legal_name: 'Example One Ltd',
      trading_name: 'Example One',
      company_number: null,
      vat_number: null,
      registered_address: {
        line1: '1 Example Street',
        city: 'Leeds',
        postcode: 'LS1 1AA',
        country: 'GB',
      },
      vat_period: 'stagger_1',
      badge_colour: BADGE_COLOURS[0].value,
    });
  });

  it('[TEN-2] sends every field of a company', () => {
    expect(
      bodyOf({
        companyNumber: 'sc 123456',
        vatNumber: 'gb 123 4567 89',
        line2: 'Unit 2',
        country: 'IE',
        vatPeriod: 'monthly',
        purchasing: true,
        fulfilment: false,
        colour: '#7A7A2E',
      }),
    ).toMatchObject({
      company_number: 'SC123456',
      vat_number: 'GB123456789',
      registered_address: { line2: 'Unit 2', country: 'IE' },
      vat_period: 'monthly',
      is_purchasing_company: true,
      is_fulfilment_provider: false,
      badge_colour: '#7A7A2E',
    });
  });

  it('[TEN-2] says nothing about the roles until someone sets them, so the first company gets both', () => {
    const body = bodyOf();
    expect(body).not.toHaveProperty('is_purchasing_company');
    expect(body).not.toHaveProperty('is_fulfilment_provider');
  });

  it('[TEN-2] an edit sends back what is stored, and never the VAT period or a role', () => {
    const stored = {
      id: '7b0c2f0e-1d4a-4c1b-9a51-000000000001',
      legal_name: 'Example One Ltd',
      trading_name: 'Example One',
      company_number: '01234567',
      vat_number: null,
      vat_period: 'stagger_2' as const,
      is_fulfilment_provider: true,
      is_purchasing_company: false,
      badge_colour: '#0F6B66',
      registered_address: {
        line1: '1 Example Street',
        city: 'Dublin',
        postcode: 'D01',
        country: 'IE',
      },
    };
    expect(companyEdit(draftOf(stored))).toEqual({
      ok: true,
      body: {
        legal_name: 'Example One Ltd',
        trading_name: 'Example One',
        company_number: '01234567',
        vat_number: null,
        registered_address: stored.registered_address,
        badge_colour: '#0F6B66',
      },
    });
  });

  it('[TEN-2] adds GB to a VAT number typed without it, and takes 9 or 12 digits only', () => {
    expect(bodyOf({ vatNumber: '123456789' }).vat_number).toBe('GB123456789');
    expect(bodyOf({ vatNumber: 'GB123456789012' }).vat_number).toBe('GB123456789012');
    for (const vatNumber of ['12345678', 'GB1234567890', 'FR123456789'])
      expect(errorsOf({ vatNumber }), vatNumber).toHaveProperty('vat_number');
  });

  it('[TEN-2] does not guess a company number that is too short', () => {
    expect(errorsOf({ companyNumber: '1234567' })).toHaveProperty('company_number');
    expect(bodyOf({ companyNumber: '01234567' }).company_number).toBe('01234567');
  });

  it('[TEN-2] names each missing field', () => {
    expect(Object.keys(errorsOf({ legalName: ' ', tradingName: '', line1: '' }))).toEqual([
      'legal_name',
      'trading_name',
      'registered_address.line1',
    ]);
    expect(errorsOf({ country: '' })).toHaveProperty(['registered_address.country']);
    expect(errorsOf({ postcode: 'L' })).toHaveProperty(['registered_address.postcode']);
    expect(errorsOf({ postcode: 'LS1 1AA LS1' })).toHaveProperty(['registered_address.postcode']);
  });

  it('[TEN-2] offers the badge colours the server takes, and none is the accent', () => {
    expect(BADGE_COLOURS).toHaveLength(8);
    for (const c of BADGE_COLOURS) expect(c.value).toMatch(/^#[0-9A-F]{6}$/);
    expect(BADGE_COLOURS.map((c) => c.value)).not.toContain('#0F6B66');
  });

  it('[TEN-2] lists the United Kingdom first, then every country by name', () => {
    expect(COUNTRIES[0]).toEqual({ value: 'GB', label: 'United Kingdom' });
    expect(new Set(COUNTRIES.map((c) => c.value)).size).toBe(COUNTRIES.length);
    expect(COUNTRIES.length).toBeGreaterThan(240);
    for (const c of COUNTRIES) expect(c.value).toMatch(/^[A-Z]{2}$/);
  });

  it('[NFR-8] puts a field the server refused back on that field', () => {
    const reply = {
      ok: false,
      status: 400,
      retryAfter: undefined,
      body: { code: 'validation', errors: [{ path: 'vat_number', message: 'Invalid' }] },
    };
    expect(serverErrors(reply, COMPANY_ERROR_FIELDS)).toEqual({ vat_number: 'Check this value.' });
    expect(serverErrors({ ...reply, status: 409 }, COMPANY_ERROR_FIELDS)).toEqual({});
    // A field with no message of its own is left to the caller, never dropped in silence.
    expect(serverErrors(reply, ['name'])).toEqual({});
  });
});
