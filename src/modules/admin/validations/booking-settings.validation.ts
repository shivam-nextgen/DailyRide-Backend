import { z } from 'zod';

/** Partial patch validation schema for global booking settings updates. */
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

/** Full validation schema enforcing cross-field invariants on global booking settings. */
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
