import { z } from 'zod';
import { PASSWORD_MAX_LENGTH } from '../helpers/password.helper.js';

/** Request body schema for admin sign-in. */
export const adminLoginBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

export type AdminLoginBody = z.output<typeof adminLoginBodySchema>;

/** Request body schema for admin password change. */
export const adminChangePasswordBodySchema = z
  .object({
    current_password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    // Strength is checked by the service so every problem is listed. This only bounds the work.
    new_password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

export type AdminChangePasswordBody = z.output<typeof adminChangePasswordBodySchema>;

/** Input schema validated when bootstrapping the initial super admin via CLI. */
export const bootstrapInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string(),
});
