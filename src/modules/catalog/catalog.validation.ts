import { z } from 'zod';
import { ActivationStatus, Language } from '../../types/enums.js';
import { pageQuerySchema } from '../../utils/pagination.js';
import { CITY_CODE, COUNTRY_CODE, STATE_CODE } from './catalog.model.js';

/** Codes are stored uppercase, so input is normalised before it is checked. */
const code = (pattern: RegExp, label: string) =>
  z.string().trim().toUpperCase().regex(pattern, `${label} has an invalid format`);

const name = z.string().trim().min(1).max(100);

export const countryCodeSchema = code(COUNTRY_CODE, 'Country code');
export const stateCodeSchema = code(STATE_CODE, 'State code');
export const cityCodeSchema = code(CITY_CODE, 'City code');

const localNames = z
  .object({
    en: name.optional(),
    hi: name.optional(),
    gu: name.optional(),
  })
  .strict();

const supportedLanguages = z
  .array(Language.schema)
  .min(1)
  .refine((languages) => new Set(languages).size === languages.length, 'Languages must be unique');

export const createCountrySchema = z
  .object({
    countryCode: countryCodeSchema,
    name,
    status: ActivationStatus.schema.default('inactive'),
  })
  .strict();

export const createStateSchema = z
  .object({
    countryCode: countryCodeSchema,
    stateCode: stateCodeSchema,
    name,
    status: ActivationStatus.schema.default('inactive'),
  })
  .strict();

export const createCitySchema = z
  .object({
    countryCode: countryCodeSchema,
    stateCode: stateCodeSchema,
    cityCode: cityCodeSchema,
    name,
    localNames: localNames.default({}),
    supportedLanguages: supportedLanguages.default(['en']),
    status: ActivationStatus.schema.default('inactive'),
  })
  .strict();

/** Codes and status are not editable here: codes are identity, status changes have their own rules. */
export const updateNameSchema = z.object({ name }).strict();

export const updateCitySchema = z
  .object({
    name: name.optional(),
    localNames: localNames.optional(),
    supportedLanguages: supportedLanguages.optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide at least one field to update');

export const listQuerySchema = z.object({
  status: ActivationStatus.schema.optional(),
});

export const listCountriesQuerySchema = pageQuerySchema.and(listQuerySchema);
export const listStatesQuerySchema = pageQuerySchema.and(
  listQuerySchema.extend({ countryCode: countryCodeSchema.optional() }),
);
export const listCitiesQuerySchema = pageQuerySchema.and(
  listQuerySchema.extend({
    countryCode: countryCodeSchema.optional(),
    stateCode: stateCodeSchema.optional(),
  }),
);

export type CreateCountryInput = z.input<typeof createCountrySchema>;
export type CreateStateInput = z.input<typeof createStateSchema>;
export type CreateCityInput = z.input<typeof createCitySchema>;
export type UpdateCityInput = z.input<typeof updateCitySchema>;
