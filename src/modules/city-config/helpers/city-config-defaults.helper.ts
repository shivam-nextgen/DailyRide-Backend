import { AppError } from '@/errors/app-error.js';
import type { CityConfigValues } from '../validations/city-config.validation.js';

/** Default starting platform commission percentage copied into version 1 of a city configuration. */
export const DEFAULT_COMMISSION_PERCENT = 5;
/** Default starting minimum fare per passenger seat in paise (20 INR). */
export const DEFAULT_MIN_FARE_PAISE = 2_000;

const COUNTRY_DEFAULTS: Readonly<Record<string, Pick<CityConfigValues, 'currency' | 'timezone'>>> =
  {
    IN: { currency: 'INR', timezone: 'Asia/Kolkata' },
  };

/**
 * Builds starting values for version 1 of a city configuration from confirmed country defaults.
 * Must only be read when bootstrapping version 1; live pricing always reads from the database.
 */
export function defaultCityConfigValues(countryCode: string): CityConfigValues {
  const country = COUNTRY_DEFAULTS[countryCode];
  if (!country) {
    throw new AppError('VALIDATION_ERROR', `No defaults exist for country ${countryCode}`, {
      errors: [
        { path: 'values', message: 'Give currency and timezone explicitly for this country' },
      ],
    });
  }
  return {
    ...country,
    commissionPercent: DEFAULT_COMMISSION_PERCENT,
    minFarePaise: DEFAULT_MIN_FARE_PAISE,
    maxDetourMeters: null,
    vehicles: {
      BIKE: { enabled: false, minPricePerKmPaise: null, maxPricePerKmPaise: null },
      CAR: { enabled: true, minPricePerKmPaise: null, maxPricePerKmPaise: null },
    },
  };
}
