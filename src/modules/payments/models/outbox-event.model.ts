import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
} from '@/database/schema-conventions.js';
import { OutboxEventStatus } from '@/types/enums.js';

export { OutboxEventStatus };

/**
 * Transactional outbox record written atomically alongside payment/wallet/booking mutations so
 * downstream BullMQ jobs never miss committed events or fire on rollbacks.
 * Migration v13 enforces unique `dedupeKey` and indexes `{ status: 1, createdAt: 1 }`.
 */
export interface OutboxEvent {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
  status: OutboxEventStatus;
  attempts: number;
  publishedAt?: Date | undefined;
  lastError?: string | undefined;
}

export type OutboxEventDocument = OutboxEvent & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const outboxEventSchema = createSchema(
  {
    eventType: { type: String, required: true, trim: true, maxlength: 128, immutable: true },
    aggregateType: { type: String, required: true, trim: true, maxlength: 64, immutable: true },
    aggregateId: { type: String, required: true, trim: true, maxlength: 128, immutable: true },
    dedupeKey: { type: String, required: true, trim: true, maxlength: 160, immutable: true },
    payload: { type: Object, required: true, immutable: true },
    status: enumField(OutboxEventStatus, { default: 'pending' }),
    attempts: countField({ min: 0, default: 0 }),
    publishedAt: { type: Date },
    lastError: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'outboxEvents' },
);

lockFields(outboxEventSchema, [
  'eventType',
  'aggregateType',
  'aggregateId',
  'dedupeKey',
  'payload',
]);

export const OutboxEventModel = defineModel<OutboxEvent>('OutboxEvent', outboxEventSchema);
