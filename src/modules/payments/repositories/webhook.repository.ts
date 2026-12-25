import { Types } from 'mongoose';
import { insertOutboxEventIdempotent, runInTransaction } from '@/database/index.js';
import type { WebhookStore } from '../interfaces/payments.interface.js';
import { OutboxEventModel } from '../models/outbox-event.model.js';
import { PaymentModel, type PaymentDocument } from '../models/payment.model.js';
import { WebhookEventModel, type WebhookEventDocument } from '../models/webhook-event.model.js';

/** Default Mongoose repository for webhook event deduplication, payment updates, and outbox writes. */
export const defaultWebhookRepository: WebhookStore = {
  runInTransaction,

  async findWebhookEvent(provider, eventId, session) {
    return WebhookEventModel.findOne({ provider, eventId })
      .session(session ?? null)
      .lean<WebhookEventDocument>()
      .exec();
  },

  async createWebhookEvent(input) {
    const created = await WebhookEventModel.create({
      provider: input.provider,
      eventId: input.eventId,
      eventType: input.eventType,
      payloadHash: input.payloadHash,
      payloadRedacted: input.payloadRedacted,
      receivedAt: input.receivedAt,
      processingStatus: 'received',
      attempts: 0,
    });
    return created.toObject() as unknown as WebhookEventDocument;
  },

  async updateWebhookStatus({
    eventDocId,
    processingStatus,
    processedAt,
    error,
    incrementAttempt,
    session,
  }) {
    const setFields: Record<string, unknown> = { processingStatus };
    if (processedAt) setFields['processedAt'] = processedAt;
    if (error !== undefined) setFields['error'] = error.slice(0, 500);
    await WebhookEventModel.updateOne(
      { _id: new Types.ObjectId(eventDocId) },
      {
        $set: setFields,
        ...(incrementAttempt ? { $inc: { attempts: 1 } } : {}),
      },
      session ? { session } : undefined,
    ).exec();
  },

  async findPaymentByOrderId(gatewayOrderId, session) {
    return PaymentModel.findOne({ gatewayOrderId, purpose: 'wallet_topup' })
      .session(session ?? null)
      .lean<PaymentDocument>()
      .exec();
  },

  async transitionPaymentStatus({
    paymentId,
    fromStatuses,
    toStatus,
    gatewayPaymentId,
    method,
    failureReason,
    session,
  }) {
    const setFields: Record<string, unknown> = { status: toStatus };
    if (gatewayPaymentId) setFields['gatewayPaymentId'] = gatewayPaymentId;
    if (method) setFields['method'] = method;
    if (failureReason) setFields['failureReason'] = failureReason.slice(0, 500);

    return PaymentModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(paymentId),
        status: { $in: [...fromStatuses] },
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<PaymentDocument>()
      .exec();
  },

  async insertOutboxEventIdempotent(input, session) {
    await insertOutboxEventIdempotent(OutboxEventModel, input, session);
  },
};
