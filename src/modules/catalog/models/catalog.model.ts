import { Schema } from 'mongoose';
import { createSchema, defineModel, enumField, lockFields } from '@/database/index.js';
import { ActivationStatus, Language } from '@/types/enums.js';

/** ISO 3166-1 alpha-2 country code format (e.g. `IN`). */
export const COUNTRY_CODE = /^[A-Z]{2}$/;
/** Subdivision part of ISO 3166-2 state code format (e.g. `GJ`). */
export const STATE_CODE = /^[A-Z0-9]{1,3}$/;
/** Stable immutable city code format (e.g. `SUR`). */
export const CITY_CODE = /^[A-Z][A-Z0-9]{1,5}$/;

const codeField = (pattern: RegExp) => ({
  type: String,
  required: true,
  trim: true,
  uppercase: true,
  immutable: true,
  match: pattern,
});

/** Country master document stored in `countries`. */
export interface Country {
  countryCode: string;
  name: string;
  status: ActivationStatus;
}

const countrySchema = createSchema(
  {
    countryCode: codeField(COUNTRY_CODE),
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    status: enumField(ActivationStatus, { default: 'inactive' }),
  },
  { collection: 'countries' },
);
lockFields(countrySchema, ['countryCode']);

/** Mongoose model for countries. */
export const CountryModel = defineModel<Country>('Country', countrySchema);

/** State master document stored in `states`. */
export interface State {
  countryCode: string;
  stateCode: string;
  name: string;
  status: ActivationStatus;
}

const stateSchema = createSchema(
  {
    countryCode: codeField(COUNTRY_CODE),
    stateCode: codeField(STATE_CODE),
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    status: enumField(ActivationStatus, { default: 'inactive' }),
  },
  { collection: 'states' },
);
lockFields(stateSchema, ['countryCode', 'stateCode']);

/** Mongoose model for states. */
export const StateModel = defineModel<State>('State', stateSchema);

/** Localized display names keyed by supported app language. */
export type LocalNames = Partial<Record<Language, string | undefined>>;

/** City master document stored in `cities`. */
export interface City {
  countryCode: string;
  stateCode: string;
  cityCode: string;
  name: string;
  /** Display name per language (e.g. `{ gu: 'સુરત' }`). Falls back to `name`. */
  localNames: LocalNames;
  supportedLanguages: Language[];
  status: ActivationStatus;
}

const citySchema = createSchema(
  {
    countryCode: codeField(COUNTRY_CODE),
    stateCode: codeField(STATE_CODE),
    cityCode: codeField(CITY_CODE),
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    localNames: {
      type: new Schema({ en: String, hi: String, gu: String }, { _id: false, strict: 'throw' }),
      default: () => ({}),
    },
    supportedLanguages: {
      type: [{ type: String, enum: [...Language.values] }],
      required: true,
      validate: {
        validator: (value: unknown) => Array.isArray(value) && value.length > 0,
        message: 'at least one supported language is required',
      },
    },
    status: enumField(ActivationStatus, { default: 'inactive' }),
  },
  { collection: 'cities' },
);
lockFields(citySchema, ['countryCode', 'stateCode', 'cityCode']);

/** Mongoose model for cities. */
export const CityModel = defineModel<City>('City', citySchema);
