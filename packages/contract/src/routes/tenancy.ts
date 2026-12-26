import { z } from 'zod';
import { defineRoute } from '../route.ts';

const Name = z.string().trim().min(1).max(200);

export const AddressSchema = z
  .object({
    line1: Name,
    line2: Name.optional(),
    city: z.string().trim().min(1).max(100),
    postcode: z.string().trim().toUpperCase().min(2).max(10),
    /** ISO 3166-1 alpha-2; GB when left out. */
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
  })
  .meta({ id: 'Address' });

/** VQ-1: quarters that end Mar/Jun/Sep/Dec, Jan/Apr/Jul/Oct or Feb/May/Aug/Nov, or months. */
export const VatPeriod = z.enum(['stagger_1', 'stagger_2', 'stagger_3', 'monthly']);
const CompanyNumber = z.string().regex(/^[A-Z0-9]{8}$/);
const VatNumber = z.string().regex(/^GB([0-9]{9}|[0-9]{12})$/);
const BadgeColour = z.string().regex(/^#[0-9A-F]{6}$/);

/** A new company (TEN-2): from the platform console, or by an admin in the first-run wizard (TEN-9). */
export const NewCompanySchema = z
  .object({
    legal_name: Name,
    trading_name: Name,
    company_number: CompanyNumber.nullable().optional(),
    vat_number: VatNumber.nullable().optional(),
    registered_address: AddressSchema,
    /** VAT quarter stagger (section 5.8); stagger 1 when left out. */
    vat_period: VatPeriod.optional(),
    /** Left out: false, except for the first company of a workspace, which is both (TEN-2). */
    is_fulfilment_provider: z.boolean().optional(),
    is_purchasing_company: z.boolean().optional(),
    badge_colour: BadgeColour.optional(),
  })
  .meta({ id: 'NewCompany' });

export type NewCompanyBody = z.infer<typeof NewCompanySchema>;

export const CompanySchema = z
  .object({
    id: z.uuid(),
    legal_name: z.string(),
    trading_name: z.string(),
    company_number: z.string().nullable(),
    vat_number: z.string().nullable(),
    vat_period: VatPeriod,
    is_fulfilment_provider: z.boolean(),
    is_purchasing_company: z.boolean(),
    badge_colour: z.string(),
  })
  .meta({ id: 'Company' });

export type Company = z.infer<typeof CompanySchema>;

/** One company with its registered address: what fills Settings, Edit company (admins). */
export const CompanyDetailSchema = CompanySchema.extend({
  registered_address: AddressSchema,
}).meta({ id: 'CompanyDetail' });

export type CompanyDetail = z.infer<typeof CompanyDetailSchema>;

/**
 * Edit company (TEN-2, ADR-105 4): the whole form, every field said, null for a number the company
 * does not have. The VAT period comes with VQ-1's confirmation (M17), so it is refused here.
 */
export const CompanyEditSchema = z
  .object({
    legal_name: Name,
    trading_name: Name,
    company_number: CompanyNumber.nullable(),
    vat_number: VatNumber.nullable(),
    // The country too: left out, it would turn a company registered abroad into a UK one.
    registered_address: AddressSchema.required({ country: true }).meta({
      id: 'CompanyEditAddress',
    }),
    badge_colour: BadgeColour,
  })
  .strict()
  .meta({ id: 'CompanyEdit' });

export type CompanyEdit = z.infer<typeof CompanyEditSchema>;

const Created = z.object({ id: z.uuid() }).meta({ id: 'Created' });

/**
 * Creates a workspace (PLAT-2, TEN-7). The plan is `free_internal` and limits are optional
 * (TEN-10). The answer carries the new id only.
 */
export const createWorkspace = defineRoute({
  id: 'createWorkspace',
  method: 'POST',
  path: '/platform/workspaces',
  summary: 'Create a workspace',
  body: z.object({
    name: Name,
    max_channel_accounts: z.number().int().min(1).nullable().optional(),
    max_users: z.number().int().min(1).nullable().optional(),
  }),
  responses: { 201: Created },
  auth: 'platform',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/** Adds a company to a workspace (TEN-2). The answer carries the new id only (PLAT-3). */
export const createCompany = defineRoute({
  id: 'createCompany',
  method: 'POST',
  path: '/platform/workspaces/:workspaceId/companies',
  summary: 'Add a company to a workspace',
  params: z.object({ workspaceId: z.uuid() }),
  body: NewCompanySchema,
  responses: { 201: Created },
  auth: 'platform',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/**
 * The companies the signed-in user may see, for the company switcher (TEN-5): their permitted
 * companies only, never the whole workspace (invariant 4).
 */
export const listCompanies = defineRoute({
  id: 'listCompanies',
  method: 'GET',
  path: '/companies',
  summary: 'Companies the signed-in user may see',
  responses: { 200: z.object({ items: z.array(CompanySchema) }) },
  auth: 'session',
  tab: 'none',
  adminOnly: false,
  companyScoped: true,
});

const companySettings = {
  auth: 'session',
  tab: 'settings',
  adminOnly: true,
  companyScoped: true,
} as const;
const CompanyParams = z.object({ companyId: z.uuid() });

/** One company, registered address included, for the edit form. 404 outside the caller's own. */
export const getCompany = defineRoute({
  id: 'getCompany',
  method: 'GET',
  path: '/companies/:companyId',
  summary: 'One company with its registered address',
  params: CompanyParams,
  responses: { 200: CompanyDetailSchema },
  ...companySettings,
});

/** Edits a company's details (TEN-2). Audited with what changed (AUD-1); answers the new state. */
export const updateCompany = defineRoute({
  id: 'updateCompany',
  method: 'PUT',
  path: '/companies/:companyId',
  summary: "Edit a company's details",
  params: CompanyParams,
  body: CompanyEditSchema,
  responses: { 200: CompanyDetailSchema },
  ...companySettings,
});

/**
 * An admin adds a company to their own workspace: the wizard's step, and later in Settings (TEN-9,
 * ADR-105 3). Audited. The answer carries the new id only; the caller is in its scope from the next
 * request on.
 */
export const addCompany = defineRoute({
  id: 'addCompany',
  method: 'POST',
  path: '/companies',
  summary: 'Add a company to your own workspace',
  body: NewCompanySchema.strict(),
  responses: { 201: Created },
  ...companySettings,
  companyScoped: false,
});

/** The settings of a workspace that an admin changes (TEN-6). */
export const WorkspaceSettingsSchema = z
  .object({
    /** ORD-9: how many hours across midnight two orders of one buyer still go together. */
    group_midnight_grace_hours: z.number().int().min(0).max(12),
  })
  .meta({ id: 'WorkspaceSettings' });

const workspaceSettings = {
  auth: 'session',
  tab: 'settings',
  adminOnly: true,
  companyScoped: false,
} as const;

export const getWorkspaceSettings = defineRoute({
  id: 'getWorkspaceSettings',
  method: 'GET',
  path: '/workspace/settings',
  summary: 'Workspace settings',
  responses: { 200: WorkspaceSettingsSchema },
  ...workspaceSettings,
});

/** Audited with what changed; the next grouping of same-buyer orders uses it. */
export const putWorkspaceSettings = defineRoute({
  id: 'putWorkspaceSettings',
  method: 'PUT',
  path: '/workspace/settings',
  summary: 'Change the workspace settings',
  body: WorkspaceSettingsSchema.strict(),
  responses: { 200: WorkspaceSettingsSchema },
  ...workspaceSettings,
});

// ---- The first-run wizard (T-0205: TEN-9) ----------------------------------------------------------

/** In the order of the wizard. */
export const SETUP_STEPS = ['mfa', 'companies', 'channels', 'carriers', 'users'] as const;

export const WorkspaceSetupSchema = z
  .object({
    /**
     * In the order of the wizard. `done`: the real thing exists now (this admin's MFA, a company, a
     * connected Amazon, eBay or website account, a connected carrier account, a second member or an
     * open invite), also when it was skipped before. `skipped`: an admin put it off; it can be taken
     * up again at any time.
     */
    steps: z.array(
      z.object({ step: z.enum(SETUP_STEPS), state: z.enum(['todo', 'done', 'skipped']) }),
    ),
    /** No step is `todo`: the wizard need not be shown. */
    finished: z.boolean(),
  })
  .meta({ id: 'WorkspaceSetup' });

export const getWorkspaceSetup = defineRoute({
  id: 'getWorkspaceSetup',
  method: 'GET',
  path: '/workspace/setup',
  summary: 'The first-run wizard: which steps are done or skipped',
  responses: { 200: WorkspaceSetupSchema },
  ...workspaceSettings,
});

/** Skips a step, or takes it up again. The same again changes nothing. Audited (AUD-1). */
export const putWorkspaceSetupStep = defineRoute({
  id: 'putWorkspaceSetupStep',
  method: 'PUT',
  path: '/workspace/setup/steps/:step',
  summary: 'Skip a step of the first-run wizard, or take it up again',
  params: z.object({ step: z.enum(SETUP_STEPS) }),
  body: z.object({ skipped: z.boolean() }).strict(),
  responses: { 200: WorkspaceSetupSchema },
  ...workspaceSettings,
});
