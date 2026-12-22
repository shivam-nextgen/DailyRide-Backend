import { AppError } from '../../errors/app-error.js';
import type { CityConfigValues } from './city-config.validation.js';

/**
 * STARTING values for a brand-new city configuration. They are copied into the database when a city
 * is first configured and are never read again. Everything that calculates a fare, a commission or a
 * limit must read the city's live configuration from the database (`getActiveCityConfig`), so that an
 * admin can change a value without a code change. A test enforces that no other module imports this file.
 *
 * Confirmed defaults (architecture document, section 0): commission 5%, minimum fare 20 rupees.
 * Bike starts disabled until legal approval. The maximum detour and the fare bands are open
 * decisions, so they start unset and an admin must set them.
 */
export const DEFAULT_COMMISSION_PERCENT = 5;
export const DEFAULT_MIN_FARE_PAISE = 2_000;

/** Country-level facts a new city starts from. Other countries must give currency and time zone explicitly. */
const COUNTRY_DEFAULTS: Readonly<Record<string, Pick<CityConfigValues, 'currency' | 'timezone'>>> =
  {
    IN: { currency: 'INR', timezone: 'Asia/Kolkata' },
  };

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
