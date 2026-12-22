import { describe, expect, it } from 'vitest';
import { CompanyDetailSchema, getCompany, updateCompany } from './index.ts';

const id = '0c8e8f0e-2f5e-4a47-9a55-0d2f4c1d9b10';
const edit = {
  legal_name: 'Example Ltd',
  trading_name: 'Example',
  company_number: '01234567',
  vat_number: 'GB123456789',
  registered_address: {
    line1: '1 Example Street',
    city: 'Testville',
    postcode: 'te1 1st',
    country: 'GB',
  },
  badge_colour: '#AA3300',
};

describe('the company edit contract (T-1804, TEN-2)', () => {
  it('[TEN-2] the form and the edit are for admins, within their companies', () => {
    for (const route of [getCompany, updateCompany]) {
      expect(route).toMatchObject({
        auth: 'session',
        tab: 'settings',
        adminOnly: true,
        companyScoped: true,
        path: '/companies/:companyId',
      });
    }
  });

  it('[TEN-2] the edit takes the whole form: names, numbers, registered address and colour', () => {
    expect(updateCompany.body.parse(edit).registered_address.postcode).toBe('TE1 1ST');
    // No company number and no VAT number are said, never left out: a gap must not clear one.
    expect(
      updateCompany.body.safeParse({ ...edit, company_number: null, vat_number: null }).success,
    ).toBe(true);
    for (const field of Object.keys(edit)) {
      const rest = Object.fromEntries(Object.entries(edit).filter(([key]) => key !== field));
      expect(updateCompany.body.safeParse(rest).success, field).toBe(false);
    }
    expect(updateCompany.body.safeParse({ ...edit, vat_number: '123456789' }).success).toBe(false);
  });

  it('[TEN-2] the country is said too: leaving it out is refused, never taken as GB', () => {
    const { country, ...rest } = edit.registered_address;
    expect(country).toBe('GB');
    expect(updateCompany.body.safeParse({ ...edit, registered_address: rest }).success).toBe(false);
  });

  it('[TEN-2] the VAT period and the company roles cannot be sent: they are refused, not ignored', () => {
    for (const extra of [
      { vat_period: 'stagger_2' },
      { is_fulfilment_provider: true },
      { is_purchasing_company: true },
    ]) {
      expect(updateCompany.body.safeParse({ ...edit, ...extra }).success).toBe(false);
    }
  });

  it('[TEN-2] the read that fills the form carries the registered address', () => {
    const company = {
      id,
      ...edit,
      vat_period: 'stagger_1',
      is_fulfilment_provider: true,
      is_purchasing_company: true,
    };
    expect(CompanyDetailSchema.safeParse(company).success).toBe(true);
    const without = { ...company, registered_address: undefined };
    expect(CompanyDetailSchema.safeParse(without).success).toBe(false);
  });
});
