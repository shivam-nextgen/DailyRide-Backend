import { createAppendOnlySchema, defineModel } from '../../database/schema-conventions.js';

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

/** Immutable: entries can be inserted but never changed or deleted through the application. */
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

export const AuditLogModel = defineModel<AuditLog>('AuditLog', auditLogSchema);
