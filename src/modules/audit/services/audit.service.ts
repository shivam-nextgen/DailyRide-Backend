import type { ClientSession } from 'mongoose';
import { getRequestId } from '@/middlewares/request-context.js';
import { requireActor } from '../helpers/actor-context.helper.js';
import { redactForAudit } from '../helpers/audit-redactor.helper.js';
import type { AuditEntryInput } from '../interfaces/audit.interface.js';
import { createAuditRepository } from '../repositories/audit.repository.js';

const ACTION_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const defaultRepository = createAuditRepository();

/**
 * Appends an immutable audit entry. Pass the transaction `session` so the audit record commits or
 * rolls back atomically with the audited change.
 */
export async function recordAudit(
  input: AuditEntryInput,
  options: { session?: ClientSession } = {},
): Promise<void> {
  if (!ACTION_FORMAT.test(input.action)) {
    throw new Error(`Audit action must look like "area.action": ${input.action}`);
  }
  const actor = input.actor ?? requireActor();
  const requestId = getRequestId();

  await defaultRepository.insert(
    {
      actorType: actor.type,
      actorId: actor.id,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      ...(input.oldValue === undefined ? {} : { oldValue: redactForAudit(input.oldValue) }),
      ...(input.newValue === undefined ? {} : { newValue: redactForAudit(input.newValue) }),
      ...(actor.ip === undefined ? {} : { ip: actor.ip }),
      ...(requestId === undefined ? {} : { requestId }),
    },
    options.session,
  );
}
