import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
} from '@/database/schema-conventions.js';
import { WebhookProcessingStatus } from '@/types/enums.js';

export { WebhookProcessingStatus };

/**
 * Inbound payment gateway webhook log.
 * Reuses migration v1 unique index `provider_eventId_unique` (`{ provider: 1, eventId: 1 }`)
 * to deduplicate retries and guard against tampered payload replays.
 */
export interface WebhookEvent {
  provider: 'razorpay';
  eventId: string;
  eventType: string;
  payloadHash: string;
  payloadRedacted: Record<string, unknown>;
  receivedAt: Date;
  processedAt?: Date | undefined;
  processingStatus: WebhookProcessingStatus;
  attempts: number;
  error?: string | undefined;
}

export type WebhookEventDocument = WebhookEvent & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const webhookEventSchema = createSchema(
  {
    provider: { type: String, enum: ['razorpay'], required: true, immutable: true },
    eventId: { type: String, required: true, trim: true, maxlength: 128, immutable: true },
    eventType: { type: String, required: true, trim: true, maxlength: 128, immutable: true },
    payloadHash: { type: String, required: true, trim: true, maxlength: 64, immutable: true },
    payloadRedacted: { type: Object, required: true, immutable: true },
    receivedAt: { type: Date, required: true, immutable: true },
    processedAt: { type: Date },
    processingStatus: enumField(WebhookProcessingStatus, { default: 'received' }),
    attempts: countField({ min: 0, default: 0 }),
    error: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'webhookEvents' },
);

lockFields(webhookEventSchema, [
  'provider',
  'eventId',
  'eventType',
  'payloadHash',
  'payloadRedacted',
  'receivedAt',
]);

export const WebhookEventModel = defineModel<WebhookEvent>('WebhookEvent', webhookEventSchema);
