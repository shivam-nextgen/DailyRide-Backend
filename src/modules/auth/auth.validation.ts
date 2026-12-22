import { z } from 'zod';
import { UserRole } from '../../types/enums.js';
import { normalizeMobile } from '../../utils/mobile.js';
import { OTP_LENGTH } from './otp.js';
import { REFRESH_TOKEN_PATTERN } from './refresh-token.js';

/** Accepts the ways people write a number and produces the stored E.164 form (+919876543210). */
export const mobileSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeMobile(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid 10-digit Indian mobile number' });
    return z.NEVER;
  }
  return normalized;
});

/** The phone signing in. device_id is required; it identifies the session and the push-token owner. */
const deviceFields = {
  device_id: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{8,128}$/, 'device_id must be 8-128 letters, digits or . _ : -'),
  fcm_token: z.string().min(1).max(4096).optional(),
  platform: z.enum(['android', 'ios']).optional(),
  app_version: z.string().min(1).max(32).optional(),
};
/** Request bodies use snake_case, as documented in the API contract. */
export const sendOtpBodySchema = z
  .object({
    mobile: mobileSchema,
    app_role: UserRole.schema,
  })
  .strict();

export const verifyOtpBodySchema = z
  .object({
    mobile: mobileSchema,
    otp: z
      .string()
      .regex(
        new RegExp(`^\\d{${String(OTP_LENGTH)}}$`),
        `The code has ${String(OTP_LENGTH)} digits`,
      ),
    app_role: UserRole.schema,
    ...deviceFields,
  })
  .strict();

export const refreshTokenBodySchema = z
  .object({ refresh_token: z.string().regex(REFRESH_TOKEN_PATTERN, 'Invalid refresh token') })
  .strict();

export type RefreshTokenBody = z.output<typeof refreshTokenBodySchema>;
export type SendOtpBody = z.output<typeof sendOtpBodySchema>;
export type VerifyOtpBody = z.output<typeof verifyOtpBodySchema>;
