import mongoose from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { recordAudit } from '../audit/audit.service.js';
import { runWithActor, systemActor } from '../audit/actor.js';
import { AdminModel } from './admin.model.js';
import { hashPassword, validatePasswordStrength } from './password.js';
import { syncSuperAdminRole } from './rbac.service.js';

const DUPLICATE_KEY = 11000;

export const bootstrapInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string(),
});
export type BootstrapInput = z.input<typeof bootstrapInputSchema>;

export interface BootstrapResult {
  /** False when a super admin already exists. Nothing was changed in that case. */
  created: boolean;
  adminId: string;
}

/**
 * Creates the first super admin, safely:
 * - Does nothing if an active super admin already exists, so running it twice (or two instances
 *   at once) can never replace or reset an existing admin's password.
 * - Rejects weak passwords before touching the database.
 * - Stores only a scrypt hash, and marks the account `mustChangePassword`.
 * - Writes the admin and its audit entry in one transaction, so there is no admin without a trail.
 * - Never logs or returns the password or hash.
 */
export async function bootstrapFirstAdmin(input: BootstrapInput): Promise<BootstrapResult> {
  const parsed = bootstrapInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', 'Invalid bootstrap input', {
      errors: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const { name, email, password } = parsed.data;

  const weaknesses = validatePasswordStrength(password, { email });
  if (weaknesses.length > 0) {
    throw new AppError('VALIDATION_ERROR', 'Password is too weak', {
      errors: weaknesses.map((message) => ({ path: 'password', message })),
    });
  }

  const roleId = await syncSuperAdminRole();

  const existing = await AdminModel.findOne({ roleId, isActive: true }).select('_id').lean();
  if (existing) return { created: false, adminId: String(existing._id) };

  const passwordHash = await hashPassword(password);
  const session = await mongoose.startSession();
  try {
    let adminId = '';
    await runWithActor(systemActor('bootstrap'), () =>
      session.withTransaction(async () => {
        const [admin] = await AdminModel.create(
          [
            {
              name,
              email,
              passwordHash,
              roleId,
              isActive: true,
              mustChangePassword: true,
              bootstrap: true,
            },
          ],
          { session },
        );
        if (!admin) throw new Error('Admin was not created');
        adminId = String(admin._id);
        await recordAudit(
          {
            action: 'admin.bootstrap',
            entity: 'admin',
            entityId: adminId,
            newValue: { name, email, role: 'super_admin', mustChangePassword: true },
          },
          { session },
        );
      }),
    );
    return { created: true, adminId };
  } catch (error) {
    if ((error as { code?: number }).code === DUPLICATE_KEY) {
      // The unique indexes allow only one bootstrap admin and one account per email, so a second
      // concurrent run lands here. If the winner is active, report it; otherwise a person must step in.
      const winner = await AdminModel.findOne({ roleId, isActive: true }).select('_id').lean();
      if (winner) return { created: false, adminId: String(winner._id) };
      throw new AppError(
        'CONFLICT',
        'The bootstrap admin was already created, or the email is taken. Use admin management to restore access.',
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
}
