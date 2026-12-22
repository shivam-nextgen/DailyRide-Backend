import { createHash } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { PaymentGateway } from '../../services/payments/razorpay-provider.js';
import { systemClock, type Clock } from '../../utils/date.js';
import type { WalletService } from '../wallet/wallet.service.js';
import { OutboxEventModel } from './outbox-event.model.js';
import { PaymentModel, type PaymentDocument } from './payment.model.js';
import { topupLedgerIdempotencyKey } from './topup.service.js';
import {
  WebhookEventModel,
  type WebhookEventDocument,
  type WebhookProcessingStatus,
} from './webhook-event.model.js';

const DUPLICATE_KEY = 11000;

export type WebhookHandlingOutcome = 'processed' | 'duplicate' | 'ignored';

export interface HandleWebhookInput {
  rawBody: Buffer;
  signature: string;
  eventIdHeader?: string | undefined;
}

export interface HandleWebhookResult {
  eventId: string;
  eventType: string;
  outcome: WebhookHandlingOutcome;
  paymentId: string | null;
}

export interface WebhookStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findWebhookEvent(
    provider: 'razorpay',
    eventId: string,
    session?: ClientSession,
  ): Promise<WebhookEventDocument | null>;
  createWebhookEvent(input: {
    provider: 'razorpay';
    eventId: string;
    eventType: string;
    payloadHash: string;
    payloadRedacted: Record<string, unknown>;
    receivedAt: Date;
  }): Promise<WebhookEventDocument>;
  updateWebhookStatus(input: {
    eventDocId: string;
    processingStatus: WebhookProcessingStatus;
    processedAt?: Date | undefined;
    error?: string | undefined;
    incrementAttempt?: boolean | undefined;
    session?: ClientSession | undefined;
  }): Promise<void>;
  findPaymentByOrderId(
    gatewayOrderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  transitionPaymentStatus(input: {
    paymentId: string;
    fromStatuses: readonly PaymentDocument['status'][];
    toStatus: PaymentDocument['status'];
    gatewayPaymentId?: string | undefined;
    method?: string | undefined;
    failureReason?: string | undefined;
    session: ClientSession;
  }): Promise<PaymentDocument | null>;
  insertOutboxEventIdempotent(
    input: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
    },
    session: ClientSession,
  ): Promise<void>;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

const paymentEntitySchema = z.object({
  id: z.string().min(1).optional(),
  order_id: z.string().min(1).optional(),
  amount: z.number().int().positive().optional(),
  currency: z.string().min(1).optional(),
  status: z.string().optional(),
  method: z.string().max(64).optional(),
  error_code: z.string().max(64).optional(),
  error_description: z.string().max(500).optional(),
});

const orderEntitySchema = z.object({
  id: z.string().min(1).optional(),
  amount: z.number().int().positive().optional(),
  currency: z.string().min(1).optional(),
  status: z.string().optional(),
});

const razorpayWebhookSchema = z.object({
  event: z.string().min(1).max(128),
  payload: z
    .object({
      payment: z.object({ entity: paymentEntitySchema }).optional(),
      order: z.object({ entity: orderEntitySchema }).optional(),
    })
    .optional(),
});

interface ParsedWebhookFields {
  eventType: string;
  orderId?: string | undefined;
  paymentId?: string | undefined;
  amountPaise?: number | undefined;
  currency?: string | undefined;
  status?: string | undefined;
  method?: string | undefined;
  failureReason?: string | undefined;
  redacted: Record<string, unknown>;
}

/** Extracts strictly allowlisted non-PII fields (drops card, UPI/VPA, email, phone, bank data). */
function parseAndRedactWebhook(rawBody: Buffer): ParsedWebhookFields {
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError('BAD_REQUEST', 'Malformed webhook JSON payload');
  }
  const parsed = razorpayWebhookSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError('BAD_REQUEST', 'Invalid webhook payload structure');
  }

  const payment = parsed.data.payload?.payment?.entity;
  const order = parsed.data.payload?.order?.entity;
  const orderId = payment?.order_id ?? order?.id;
  const paymentId = payment?.id;
  const amountPaise = payment?.amount ?? order?.amount;
  const currency = payment?.currency ?? order?.currency;
  const status = payment?.status ?? order?.status;
  const method = payment?.method;
  const failureReason = payment?.error_description ?? payment?.error_code;

  const redacted: Record<string, unknown> = {
    event: parsed.data.event,
    ...(orderId ? { orderId } : {}),
    ...(paymentId ? { paymentId } : {}),
    ...(amountPaise !== undefined ? { amountPaise } : {}),
    ...(currency ? { currency } : {}),
    ...(status ? { status } : {}),
    ...(method ? { method } : {}),
    ...(payment?.error_code ? { errorCode: payment.error_code } : {}),
  };

  return {
    eventType: parsed.data.event,
    orderId,
    paymentId,
    amountPaise,
    currency,
    status,
    method,
    failureReason,
    redacted,
  };
}

function sha256Hex(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

const defaultStore: WebhookStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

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
    await OutboxEventModel.updateOne(
      { dedupeKey: input.dedupeKey },
      {
        $setOnInsert: {
          eventType: input.eventType,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          status: 'pending',
          attempts: 0,
        },
      },
      { upsert: true, session },
    ).exec();
  },
};

export interface WebhookServiceDependencies {
  gateway: PaymentGateway;
  wallet: WalletService;
  store?: WebhookStore;
  clock?: Clock;
}

export interface WebhookService {
  handleWebhook(input: HandleWebhookInput): Promise<HandleWebhookResult>;
}

const CAPTURE_EVENTS = new Set(['payment.captured', 'order.paid']);

/**
 * Processes Razorpay webhooks with:
 * - Constant-time raw-body HMAC-SHA256 verification before JSON parsing or DB writes.
 * - Event deduplication keyed by `(provider, eventId)` + payloadHash tamper check.
 * - Safe retry of previously `failed` events.
 * - Out-of-order state guards (`captured` is never downgraded to `authorized` or `failed`).
 * - Shared ledger key `topup:<paymentId>` so webhook + checkout verify never double-credit.
 * - Transactional outbox insertion committed atomically with payment & wallet updates.
 */
export function createWebhookService(deps: WebhookServiceDependencies): WebhookService {
  const { gateway, wallet } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async handleWebhook(input) {
      if (!Buffer.isBuffer(input.rawBody) || input.rawBody.length === 0) {
        throw new AppError('BAD_REQUEST', 'Raw webhook request body is required');
      }
      const signature = input.signature.trim();
      if (!gateway.verifyWebhookSignature(input.rawBody, signature)) {
        throw new AppError('SIGNATURE_INVALID', 'Invalid webhook signature');
      }

      const payloadHash = sha256Hex(input.rawBody);
      const eventId = (input.eventIdHeader?.trim() || payloadHash).slice(0, 128);
      const fields = parseAndRedactWebhook(input.rawBody);
      const now = clock.now();

      // Persist or inspect inbound event before executing side effects.
      let eventDoc = await store.findWebhookEvent('razorpay', eventId);
      if (eventDoc) {
        if (eventDoc.payloadHash !== payloadHash) {
          throw new AppError('CONFLICT', 'Webhook event ID reused with a different payload');
        }
        if (eventDoc.processingStatus === 'processed' || eventDoc.processingStatus === 'ignored') {
          return {
            eventId,
            eventType: fields.eventType,
            outcome: 'duplicate',
            paymentId: null,
          };
        }
      } else {
        try {
          eventDoc = await store.createWebhookEvent({
            provider: 'razorpay',
            eventId,
            eventType: fields.eventType,
            payloadHash,
            payloadRedacted: fields.redacted,
            receivedAt: now,
          });
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
          const raced = await store.findWebhookEvent('razorpay', eventId);
          if (!raced) throw error;
          if (raced.payloadHash !== payloadHash) {
            throw new AppError('CONFLICT', 'Webhook event ID reused with a different payload');
          }
          if (raced.processingStatus === 'processed' || raced.processingStatus === 'ignored') {
            return {
              eventId,
              eventType: fields.eventType,
              outcome: 'duplicate',
              paymentId: null,
            };
          }
          eventDoc = raced;
        }
      }

      const eventDocId = eventDoc._id.toHexString();

      try {
        const result = await store.runInTransaction(async (session) => {
          if (!fields.orderId) {
            await store.updateWebhookStatus({
              eventDocId,
              processingStatus: 'ignored',
              processedAt: now,
              incrementAttempt: true,
              session,
            });
            return { outcome: 'ignored' as const, paymentId: null };
          }

          const payment = await store.findPaymentByOrderId(fields.orderId, session);
          if (!payment) {
            await store.updateWebhookStatus({
              eventDocId,
              processingStatus: 'ignored',
              processedAt: now,
              incrementAttempt: true,
              session,
            });
            return { outcome: 'ignored' as const, paymentId: null };
          }

          const paymentIdHex = payment._id.toHexString();

          if (CAPTURE_EVENTS.has(fields.eventType)) {
            if (fields.amountPaise !== undefined && fields.amountPaise !== payment.amountPaise) {
              throw new AppError('CONFLICT', 'Webhook payment amount does not match order');
            }
            if (fields.currency !== undefined && fields.currency !== payment.currency) {
              throw new AppError('CONFLICT', 'Webhook payment currency does not match order');
            }

            // Verified capture can promote created | authorized | failed -> captured.
            const transitioned = await store.transitionPaymentStatus({
              paymentId: paymentIdHex,
              fromStatuses: ['created', 'authorized', 'failed'],
              toStatus: 'captured',
              gatewayPaymentId: fields.paymentId,
              method: fields.method,
              session,
            });

            // Always ensure wallet credit and outbox are recorded idempotently (even if checkout
            // verify already transitioned the payment just moments earlier).
            if (transitioned || payment.status === 'captured') {
              if (
                payment.status === 'captured' &&
                fields.paymentId &&
                payment.gatewayPaymentId &&
                payment.gatewayPaymentId !== fields.paymentId
              ) {
                throw new AppError(
                  'CONFLICT',
                  'Order already captured with a different gatewayPaymentId',
                );
              }

              await wallet.recordLedgerEntry({
                userId: payment.userId.toHexString(),
                ownerRole: 'passenger',
                type: 'credit',
                source: 'razorpay_topup',
                amountPaise: payment.amountPaise,
                referenceType: 'payment',
                referenceId: paymentIdHex,
                idempotencyKey: topupLedgerIdempotencyKey(paymentIdHex),
                description: 'Wallet top-up via Razorpay webhook',
                session,
              });

              await store.insertOutboxEventIdempotent(
                {
                  eventType: 'payment.captured',
                  aggregateType: 'payment',
                  aggregateId: paymentIdHex,
                  dedupeKey: `payment.captured:${paymentIdHex}`,
                  payload: {
                    paymentId: paymentIdHex,
                    userId: payment.userId.toHexString(),
                    gatewayOrderId: fields.orderId,
                    ...(fields.paymentId ? { gatewayPaymentId: fields.paymentId } : {}),
                    amountPaise: payment.amountPaise,
                    currency: payment.currency,
                  },
                },
                session,
              );
            }

            await store.updateWebhookStatus({
              eventDocId,
              processingStatus: 'processed',
              processedAt: now,
              incrementAttempt: true,
              session,
            });
            return { outcome: 'processed' as const, paymentId: paymentIdHex };
          }

          if (fields.eventType === 'payment.authorized') {
            // Out-of-order guard: never downgrade captured -> authorized.
            await store.transitionPaymentStatus({
              paymentId: paymentIdHex,
              fromStatuses: ['created'],
              toStatus: 'authorized',
              gatewayPaymentId: fields.paymentId,
              method: fields.method,
              session,
            });
            await store.updateWebhookStatus({
              eventDocId,
              processingStatus: 'processed',
              processedAt: now,
              incrementAttempt: true,
              session,
            });
            return { outcome: 'processed' as const, paymentId: paymentIdHex };
          }

          if (fields.eventType === 'payment.failed') {
            // Out-of-order guard: never downgrade captured -> failed.
            const failed = await store.transitionPaymentStatus({
              paymentId: paymentIdHex,
              fromStatuses: ['created', 'authorized'],
              toStatus: 'failed',
              gatewayPaymentId: fields.paymentId,
              method: fields.method,
              failureReason: fields.failureReason,
              session,
            });
            if (failed) {
              await store.insertOutboxEventIdempotent(
                {
                  eventType: 'payment.failed',
                  aggregateType: 'payment',
                  aggregateId: paymentIdHex,
                  dedupeKey: `payment.failed:${paymentIdHex}:${fields.paymentId ?? eventId}`,
                  payload: {
                    paymentId: paymentIdHex,
                    userId: payment.userId.toHexString(),
                    gatewayOrderId: fields.orderId,
                    ...(fields.paymentId ? { gatewayPaymentId: fields.paymentId } : {}),
                    amountPaise: payment.amountPaise,
                    currency: payment.currency,
                  },
                },
                session,
              );
            }
            await store.updateWebhookStatus({
              eventDocId,
              processingStatus: 'processed',
              processedAt: now,
              incrementAttempt: true,
              session,
            });
            return { outcome: 'processed' as const, paymentId: paymentIdHex };
          }

          await store.updateWebhookStatus({
            eventDocId,
            processingStatus: 'ignored',
            processedAt: now,
            incrementAttempt: true,
            session,
          });
          return { outcome: 'ignored' as const, paymentId: paymentIdHex };
        });

        return {
          eventId,
          eventType: fields.eventType,
          outcome: result.outcome,
          paymentId: result.paymentId,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Webhook processing failed';
        await store.updateWebhookStatus({
          eventDocId,
          processingStatus: 'failed',
          error: message,
          incrementAttempt: true,
        });
        throw error;
      }
    },
  };
}
