import type { Actor } from '@/modules/audit/index.js';

/**
 * Global booking policy defaults stored under `appSettings.key = 'booking_settings'`.
 * Migration v1 enforces unique `appSettings.key_unique`.
 */
export interface BookingSettings {
  approvalTimeoutMinutes: number;
  instantBookingAllowed: boolean;
  freeCancelMinutesBeforeDeparture: number;
  lateCancelMinutesBeforeDeparture: number;
  lateCancelFeeBasisPoints: number;
  veryLateCancelFeeBasisPoints: number;
  driverStrikeSuspensionThreshold: number;
}

/** Partial patch payload allowed when updating global booking settings. */
export type BookingSettingsPatch = {
  [K in keyof BookingSettings]?: BookingSettings[K] | undefined;
};

/** Persistence contract for global booking settings. */
export interface BookingSettingsStore {
  get(): Promise<BookingSettings | null>;
  save(value: BookingSettings, reason: string): Promise<void>;
}

/** Service contract for reading and updating global booking settings with audit trails. */
export interface BookingSettingsService {
  get(): Promise<BookingSettings>;
  update(input: {
    patch: BookingSettingsPatch;
    reason: string;
    actor?: Actor;
  }): Promise<BookingSettings>;
}
