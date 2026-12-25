import type { ClientSession } from 'mongoose';
import { getRequestId } from '../../middlewares/request-context.js';
import { requireActor, type Actor } from './actor.js';
import { AuditLogModel } from './audit.model.js';

const ACTION_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const MAX_DEPTH = 8;
/**
 * Any key containing one of these words is replaced before it reaches the audit log. Hash-like keys are covered
 * by their prefix (`passwordHash`, `tokenHash`, `otpHash`). A bare word such as `hash` is not listed because
 * non-secret fingerprints like `boundaryHash` are useful in the trail.
 */
const SENSITIVE_KEY_PARTS = [
  'password',
  'token',
  'secret',
  'otp',
  'signature',
  'apikey',
  'bankaccount',
  'accountnumber',
  'upi',
  'documentnumber',
  'aadhaar',
  'pannumber',
  'licencenumber',
  'ocrrawtext',
  'fronturl',
  'backurl',
  'twofactor',
  'authorization',
  'cookie',
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

/**
 * Copies a value for storage in an audit entry, replacing sensitive fields with `[REDACTED]`
 * and converting ObjectIds to strings. Audit values describe what changed, never credentials.
 */
export function redactForAudit(value: unknown, depth = 0): unknown {
  // Booleans and numbers cannot hold a secret, so flags like mustChangePassword stay readable.
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (depth >= MAX_DEPTH) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => redactForAudit(item, depth + 1));
  if ('toHexString' in value && typeof value.toHexString === 'function') {
    return (value as { toHexString(): string }).toHexString();
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      isSensitiveKey(key) && typeof item !== 'boolean' && typeof item !== 'number'
        ? '[REDACTED]'
        : redactForAudit(item, depth + 1),
    ]),
  );
}

export interface AuditEntryInput {
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  /** Defaults to the actor bound to the current request or job. */
  actor?: Actor;
}

/**
 * Appends an immutable audit entry. Pass the transaction `session` so the entry commits or rolls
 * back together with the change it describes. Throws if there is no actor, rather than
 * recording an anonymous change.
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

  await AuditLogModel.create(
    [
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
    ],
    options.session ? { session: options.session } : {},
  );
}
