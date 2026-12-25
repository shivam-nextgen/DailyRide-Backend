import type { AuditRepository } from '../interfaces/audit.interface.js';
import { AuditLogModel } from '../models/audit.model.js';

/** Creates the Mongoose-backed append-only repository for `auditLogs`. */
export function createAuditRepository(): AuditRepository {
  return {
    async insert(entry, session) {
      await AuditLogModel.create([entry], session ? { session } : {});
    },
  };
}
