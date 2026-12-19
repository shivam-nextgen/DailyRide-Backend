import { Schema } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
} from '../../database/schema-conventions.js';
import { ActivationStatus, Language } from '../../types/enums.js';

/**
 * Geographic catalog: country, then state, then city. Rides, bookings and fares reference a city by
 * its ObjectId (`cityId`). The codes below are only the stable, human-readable identity.
 *
 * Catalog documents are never deleted, because rides and bookings point at them. A city or state that
 * is no longer served is set to `inactive` instead.
 */

export const COUNTRY_CODE = /^[A-Z]{2}$/; // ISO 3166-1 alpha-2, for example IN
export const STATE_CODE = /^[A-Z0-9]{1,3}$/; // subdivision part of ISO 3166-2, for example GJ
export const CITY_CODE = /^[A-Z][A-Z0-9]{1,5}$/; // for example SUR

const codeField = (pattern: RegExp) => ({
  type: String,
  required: true,
  trim: true,
  uppercase: true,
  immutable: true, // codes are identity: they never change after creation
  match: pattern,
});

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
export const CountryModel = defineModel<Country>('Country', countrySchema);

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
export const StateModel = defineModel<State>('State', stateSchema);

export type LocalNames = Partial<Record<Language, string | undefined>>;

export interface City {
  countryCode: string;
  stateCode: string;
  cityCode: string;
  name: string;
  /** Display name per language, for example `{ gu: 'સુરત' }`. Falls back to `name`. */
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
export const CityModel = defineModel<City>('City', citySchema);
