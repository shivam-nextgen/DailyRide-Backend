import { createSchema, defineModel } from '@/database/schema-conventions.js';
import type { BookingSettings } from '../interfaces/booking-settings.interface.js';

export const BOOKING_SETTINGS_KEY = 'booking_settings';

/** Default global booking policy values when no override is persisted in `appSettings`. */
export const DEFAULT_BOOKING_SETTINGS: Readonly<BookingSettings> = Object.freeze({
  approvalTimeoutMinutes: 15,
  instantBookingAllowed: true,
  freeCancelMinutesBeforeDeparture: 60,
  lateCancelMinutesBeforeDeparture: 15,
  lateCancelFeeBasisPoints: 1_000, // 10%
  veryLateCancelFeeBasisPoints: 2_500, // 25%
  driverStrikeSuspensionThreshold: 3,
});

/** Key/value global configuration document stored in `appSettings`. */
export interface AppSetting {
  key: string;
  value: Record<string, unknown>;
  reason?: string | undefined;
}

const appSettingSchema = createSchema(
  {
    key: { type: String, required: true, trim: true, maxlength: 120, immutable: true },
    value: { type: Object, required: true },
    reason: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'appSettings' },
);

export const AppSettingModel = defineModel<AppSetting>('AppSetting', appSettingSchema);
