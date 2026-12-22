import type { ReactNode } from 'react';
import { Combobox } from '../kit/Combobox.tsx';
import { Field, Input } from '../kit/Field.tsx';
import { cn } from '../lib/cn.ts';
import {
  BADGE_COLOURS,
  COUNTRIES,
  type CompanyDraft,
  type CompanyErrors,
} from '../lib/companyForm.ts';

/** A titled group of fields. The title sits beside them when there is room, above them otherwise. */
export function FieldGroup({
  title,
  note,
  children,
}: {
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <fieldset className="grid min-w-0 gap-x-8 gap-y-3 border-t border-divider py-5 first:border-t-0 first:pt-0 last:pb-0 md:grid-cols-[180px_minmax(0,1fr)]">
      <legend className="sr-only">{title}</legend>
      <div aria-hidden>
        <p className="text-13 font-semibold">{title}</p>
        {note !== undefined && <p className="mt-1 text-xs text-ink-muted">{note}</p>}
      </div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

/** TEN-2: the fields a company has when it is added and when it is edited. */
export function CompanyFields({
  draft,
  set,
  errors,
  storedColour,
  children,
}: {
  draft: CompanyDraft;
  set: (patch: Partial<CompanyDraft>) => void;
  errors: CompanyErrors;
  /** The colour the company has now: on offer too when it is none of the swatches. */
  storedColour?: string;
  /** More groups, before the badge colour. */
  children?: ReactNode;
}) {
  const colours: ReadonlyArray<{ value: string; label: string }> =
    storedColour === undefined || BADGE_COLOURS.some((c) => c.value === storedColour)
      ? BADGE_COLOURS
      : [{ value: storedColour, label: 'Current colour' }, ...BADGE_COLOURS];
  return (
    <>
      <FieldGroup title="Company" note="As registered at Companies House.">
        <Field label="Legal name" required error={errors.legal_name}>
          <Input
            value={draft.legalName}
            onChange={(v) => {
              set({ legalName: v });
            }}
            maxLength={200}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Trading name"
          required
          error={errors.trading_name}
          hint="Shown across OmniBridge."
        >
          <Input
            value={draft.tradingName}
            onChange={(v) => {
              set({ tradingName: v });
            }}
            maxLength={200}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Company number"
          error={errors.company_number}
          hint="8 characters, for example 01234567."
        >
          <Input
            value={draft.companyNumber}
            onChange={(v) => {
              set({ companyNumber: v });
            }}
            maxLength={20}
            autoComplete="off"
            className="ref"
          />
        </Field>
        <Field
          label="VAT number"
          error={errors.vat_number}
          hint="Leave empty if it is not VAT registered."
        >
          <Input
            value={draft.vatNumber}
            onChange={(v) => {
              set({ vatNumber: v });
            }}
            maxLength={24}
            autoComplete="off"
            className="ref"
          />
        </Field>
      </FieldGroup>

      <FieldGroup title="Registered address">
        <Field
          label="Address line 1"
          required
          error={errors['registered_address.line1']}
          className="sm:col-span-2"
        >
          <Input
            value={draft.line1}
            onChange={(v) => {
              set({ line1: v });
            }}
            maxLength={200}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Address line 2"
          error={errors['registered_address.line2']}
          className="sm:col-span-2"
        >
          <Input
            value={draft.line2}
            onChange={(v) => {
              set({ line2: v });
            }}
            maxLength={200}
            autoComplete="off"
          />
        </Field>
        <Field label="Town or city" required error={errors['registered_address.city']}>
          <Input
            value={draft.city}
            onChange={(v) => {
              set({ city: v });
            }}
            maxLength={100}
            autoComplete="off"
          />
        </Field>
        <Field label="Postcode" required error={errors['registered_address.postcode']}>
          <Input
            value={draft.postcode}
            onChange={(v) => {
              set({ postcode: v });
            }}
            maxLength={12}
            autoComplete="off"
          />
        </Field>
        <Field label="Country" required error={errors['registered_address.country']}>
          <Combobox
            options={COUNTRIES}
            value={draft.country === '' ? null : draft.country}
            onChange={(v) => {
              set({ country: v ?? '' });
            }}
          />
        </Field>
      </FieldGroup>

      {children}

      <FieldGroup title="Badge colour" note="Marks the company in lists.">
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          {colours.map((c) => {
            const on = draft.colour === c.value;
            return (
              <label
                key={c.value}
                title={c.label}
                className={cn(
                  'relative grid size-9 cursor-pointer place-items-center rounded-full border has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand-600',
                  on ? 'border-side' : 'border-transparent hover:border-border',
                )}
              >
                <input
                  type="radio"
                  name="badge-colour"
                  className="sr-only"
                  checked={on}
                  onChange={() => {
                    set({ colour: c.value });
                  }}
                />
                <span className="sr-only">{c.label}</span>
                <span
                  aria-hidden
                  className="size-6 rounded-full"
                  style={{ backgroundColor: c.value }}
                />
              </label>
            );
          })}
          <span className="ml-1 text-13 text-ink-muted" aria-hidden>
            {colours.find((c) => c.value === draft.colour)?.label}
          </span>
        </div>
      </FieldGroup>
    </>
  );
}
