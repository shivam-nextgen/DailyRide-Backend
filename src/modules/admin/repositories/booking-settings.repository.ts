import type {
  BookingSettings,
  BookingSettingsStore,
} from '../interfaces/booking-settings.interface.js';
import {
  AppSettingModel,
  BOOKING_SETTINGS_KEY,
  DEFAULT_BOOKING_SETTINGS,
} from '../models/app-setting.model.js';
import { bookingSettingsSchema } from '../validations/booking-settings.validation.js';

/** Default Mongoose repository storing global booking policy under `appSettings`. */
export const defaultBookingSettingsStore: BookingSettingsStore = {
  async get(): Promise<BookingSettings | null> {
    const doc = await AppSettingModel.findOne({ key: BOOKING_SETTINGS_KEY }).lean().exec();
    if (!doc) return null;
    const parsed = bookingSettingsSchema.safeParse({
      ...DEFAULT_BOOKING_SETTINGS,
      ...doc.value,
    });
    return parsed.success ? parsed.data : null;
  },

  async save(value: BookingSettings, reason: string): Promise<void> {
    await AppSettingModel.updateOne(
      { key: BOOKING_SETTINGS_KEY },
      { $set: { value, reason } },
      { upsert: true },
    ).exec();
  },
};
