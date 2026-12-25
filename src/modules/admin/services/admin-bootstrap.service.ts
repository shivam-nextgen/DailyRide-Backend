import { isDuplicateKeyError, runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { runWithActor, systemActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { hashPassword, validatePasswordStrength } from '../helpers/password.helper.js';
import type { BootstrapInput, BootstrapResult } from '../interfaces/admin-auth.interface.js';
import { AdminModel } from '../models/admin.model.js';
import { bootstrapInputSchema } from '../validations/admin-auth.validation.js';
import { syncSuperAdminRole } from './rbac.service.js';

/**
 * Creates the first super admin, safely and idempotently:
 * - Does nothing if an active super admin already exists.
 * - Rejects weak passwords before touching the database.
 * - Stores only a scrypt hash and sets `mustChangePassword: true`.
 * - Writes the admin and its audit entry in one transaction.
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
  try {
    let adminId = '';
    await runWithActor(systemActor('bootstrap'), () =>
      runInTransaction(async (session) => {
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
    if (isDuplicateKeyError(error)) {
      const winner = await AdminModel.findOne({ roleId, isActive: true }).select('_id').lean();
      if (winner) return { created: false, adminId: String(winner._id) };
      throw new AppError(
        'CONFLICT',
        'The bootstrap admin was already created, or the email is taken. Use admin management to restore access.',
      );
    }
    throw error;
  }
}
