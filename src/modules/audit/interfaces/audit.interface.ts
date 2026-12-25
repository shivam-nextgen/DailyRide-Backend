import type { ClientSession } from 'mongoose';

/** Actor performing an audited mutation (human admin/user or automated system job). */
export interface Actor {
  type: 'admin' | 'user' | 'system';
  /** Admin or user ObjectId hex, or fixed system label such as `seed` or `bootstrap`. */
  id: string;
  ip?: string;
}

/** Input payload for appending an immutable audit log entry. */
export interface AuditEntryInput {
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  /** Defaults to the `AsyncLocalStorage` actor bound to the current request or job. */
  actor?: Actor;
}

/** Document payload persisted into the append-only `auditLogs` collection. */
export interface PersistAuditRecord {
  actorType: Actor['type'];
  actorId: string;
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  ip?: string;
  requestId?: string;
}

/** Persistence boundary for append-only audit logs. */
export interface AuditRepository {
  insert(entry: PersistAuditRecord, session?: ClientSession): Promise<void>;
}
