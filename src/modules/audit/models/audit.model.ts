import { createAppendOnlySchema, defineModel } from '@/database/index.js';

/** Immutable audit entry persisted in the append-only `auditLogs` collection. */
export interface AuditLog {
  actorType: 'admin' | 'user' | 'system';
  actorId: string;
  /** `area.action`, for example `admin.bootstrap` or `wallet.adjust`. */
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  ip?: string;
  requestId?: string;
  createdAt: Date;
}

const auditLogSchema = createAppendOnlySchema(
  {
    actorType: { type: String, enum: ['admin', 'user', 'system'], required: true },
    actorId: { type: String, required: true },
    action: { type: String, required: true },
    entity: { type: String, required: true },
    entityId: { type: String, required: true },
    oldValue: { type: Object },
    newValue: { type: Object },
    ip: { type: String },
    requestId: { type: String },
  },
  { collection: 'auditLogs' },
);

/** Append-only Mongoose model for `auditLogs`. */
export const AuditLogModel = defineModel<AuditLog>('AuditLog', auditLogSchema);
