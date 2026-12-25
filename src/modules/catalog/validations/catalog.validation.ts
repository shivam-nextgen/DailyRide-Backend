import { z } from 'zod';
import { ActivationStatus, Language } from '@/types/enums.js';
import { pageQuerySchema } from '@/utils/pagination.js';
import { CITY_CODE, COUNTRY_CODE, STATE_CODE } from '../models/catalog.model.js';

const code = (pattern: RegExp, label: string) =>
  z.string().trim().toUpperCase().regex(pattern, `${label} has an invalid format`);

const name = z.string().trim().min(1).max(100);

/** Validates and uppercases an ISO alpha-2 country code. */
export const countryCodeSchema = code(COUNTRY_CODE, 'Country code');
/** Validates and uppercases a state subdivision code. */
export const stateCodeSchema = code(STATE_CODE, 'State code');
/** Validates and uppercases a city code. */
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

/** Request schema for creating a country. */
export const createCountrySchema = z
  .object({
    countryCode: countryCodeSchema,
    name,
    status: ActivationStatus.schema.default('inactive'),
  })
  .strict();

/** Request schema for creating a state under a country. */
export const createStateSchema = z
  .object({
    countryCode: countryCodeSchema,
    stateCode: stateCodeSchema,
    name,
    status: ActivationStatus.schema.default('inactive'),
  })
  .strict();

/** Request schema for creating a city under a state. */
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

/** Request schema for renaming a country or state (codes and status cannot be edited here). */
export const updateNameSchema = z.object({ name }).strict();

/** Request schema for updating editable city metadata. */
export const updateCitySchema = z
  .object({
    name: name.optional(),
    localNames: localNames.optional(),
    supportedLanguages: supportedLanguages.optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide at least one field to update');

/** Optional activation status filter shared across catalog list queries. */
export const listQuerySchema = z.object({
  status: ActivationStatus.schema.optional(),
});

/** Paginated list query schema for countries. */
export const listCountriesQuerySchema = pageQuerySchema.and(listQuerySchema);
/** Paginated list query schema for states. */
export const listStatesQuerySchema = pageQuerySchema.and(
  listQuerySchema.extend({ countryCode: countryCodeSchema.optional() }),
);
/** Paginated list query schema for cities. */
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
