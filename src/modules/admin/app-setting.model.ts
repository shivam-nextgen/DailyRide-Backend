import { z } from 'zod';
import { createSchema, defineModel } from '../../database/schema-conventions.js';
import type { Actor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';

export const BOOKING_SETTINGS_KEY = 'booking_settings';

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

export const DEFAULT_BOOKING_SETTINGS: Readonly<BookingSettings> = Object.freeze({
  approvalTimeoutMinutes: 15,
  instantBookingAllowed: true,
  freeCancelMinutesBeforeDeparture: 60,
  lateCancelMinutesBeforeDeparture: 15,
  lateCancelFeeBasisPoints: 1_000, // 10%
  veryLateCancelFeeBasisPoints: 2_500, // 25%
  driverStrikeSuspensionThreshold: 3,
});

export const bookingSettingsPatchSchema = z
  .object({
    approvalTimeoutMinutes: z.number().int().min(1).max(120),
    instantBookingAllowed: z.boolean(),
    freeCancelMinutesBeforeDeparture: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    lateCancelMinutesBeforeDeparture: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    lateCancelFeeBasisPoints: z.number().int().min(0).max(10_000),
    veryLateCancelFeeBasisPoints: z.number().int().min(0).max(10_000),
    driverStrikeSuspensionThreshold: z.number().int().min(1).max(10),
  })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide at least one setting to update');

export type BookingSettingsPatch = z.infer<typeof bookingSettingsPatchSchema>;

export const bookingSettingsSchema = z
  .object({
    approvalTimeoutMinutes: z.number().int().min(1).max(120),
    instantBookingAllowed: z.boolean(),
    freeCancelMinutesBeforeDeparture: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    lateCancelMinutesBeforeDeparture: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    lateCancelFeeBasisPoints: z.number().int().min(0).max(10_000),
    veryLateCancelFeeBasisPoints: z.number().int().min(0).max(10_000),
    driverStrikeSuspensionThreshold: z.number().int().min(1).max(10),
  })
  .strict()
  .superRefine((settings, ctx) => {
    if (settings.lateCancelMinutesBeforeDeparture > settings.freeCancelMinutesBeforeDeparture) {
      ctx.addIssue({
        code: 'custom',
        path: ['lateCancelMinutesBeforeDeparture'],
        message: 'Must not exceed freeCancelMinutesBeforeDeparture',
      });
    }
    if (settings.lateCancelFeeBasisPoints > settings.veryLateCancelFeeBasisPoints) {
      ctx.addIssue({
        code: 'custom',
        path: ['lateCancelFeeBasisPoints'],
        message: 'Must not exceed veryLateCancelFeeBasisPoints',
      });
    }
  });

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

export interface BookingSettingsStore {
  get(): Promise<BookingSettings | null>;
  save(value: BookingSettings, reason: string): Promise<void>;
}

const defaultStore: BookingSettingsStore = {
  async get() {
    const doc = await AppSettingModel.findOne({ key: BOOKING_SETTINGS_KEY }).lean().exec();
    if (!doc) return null;
    const parsed = bookingSettingsSchema.safeParse({
      ...DEFAULT_BOOKING_SETTINGS,
      ...doc.value,
    });
    return parsed.success ? parsed.data : null;
  },
  async save(value, reason) {
    await AppSettingModel.updateOne(
      { key: BOOKING_SETTINGS_KEY },
      { $set: { value, reason } },
      { upsert: true },
    ).exec();
  },
};

export interface BookingSettingsService {
  get(): Promise<BookingSettings>;
  update(input: {
    patch: BookingSettingsPatch;
    reason: string;
    actor?: Actor;
  }): Promise<BookingSettings>;
}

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
  const store = deps.store ?? defaultStore;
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
    async get() {
      return (await store.get()) ?? { ...DEFAULT_BOOKING_SETTINGS };
    },

    async update(input) {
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
