import { z } from 'zod';
import { UserRole } from '../../types/enums.js';
import { normalizeMobile } from '../../utils/mobile.js';
import { OTP_LENGTH } from './otp.js';

/** Accepts the ways people write a number and produces the stored E.164 form (+919876543210). */
export const mobileSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeMobile(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid 10-digit Indian mobile number' });
    return z.NEVER;
  }
  return normalized;
});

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
  })
  .strict();

export type SendOtpBody = z.output<typeof sendOtpBodySchema>;
export type VerifyOtpBody = z.output<typeof verifyOtpBodySchema>;
