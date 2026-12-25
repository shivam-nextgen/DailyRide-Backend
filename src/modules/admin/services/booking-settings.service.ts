import type { Actor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import type {
  BookingSettings,
  BookingSettingsService,
  BookingSettingsStore,
} from '../interfaces/booking-settings.interface.js';
import { BOOKING_SETTINGS_KEY, DEFAULT_BOOKING_SETTINGS } from '../models/app-setting.model.js';
import { defaultBookingSettingsStore } from '../repositories/booking-settings.repository.js';
import { bookingSettingsSchema } from '../validations/booking-settings.validation.js';

export { DEFAULT_BOOKING_SETTINGS };

/** Creates the global booking policy settings service with mandatory audit logging. */
export function createBookingSettingsService(
  deps: {
    store?: BookingSettingsStore;
    audit?: (input: {
      action: string;
      entity: string;
      entityId: string;
      oldValue: unknown;
      newValue: unknown;
      actor?: Actor;
    }) => Promise<void>;
  } = {},
): BookingSettingsService {
  const store = deps.store ?? defaultBookingSettingsStore;
  const writeAudit =
    deps.audit ??
    ((entry) =>
      recordAudit({
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        oldValue: entry.oldValue,
        newValue: entry.newValue,
        ...(entry.actor ? { actor: entry.actor } : {}),
      }));

  return {
    async get(): Promise<BookingSettings> {
      return (await store.get()) ?? { ...DEFAULT_BOOKING_SETTINGS };
    },

    async update(input): Promise<BookingSettings> {
      const current = (await store.get()) ?? { ...DEFAULT_BOOKING_SETTINGS };
      const next = bookingSettingsSchema.parse({ ...current, ...input.patch });
      await store.save(next, input.reason.trim());
      await writeAudit({
        action: 'settings.booking_updated',
        entity: 'appSettings',
        entityId: BOOKING_SETTINGS_KEY,
        oldValue: current,
        newValue: next,
        ...(input.actor ? { actor: input.actor } : {}),
      });
      return next;
    },
  };
}
