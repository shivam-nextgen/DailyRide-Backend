import { createHash } from 'node:crypto';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import type {
  ParsedWebhookFields,
  WebhookService,
  WebhookServiceDependencies,
} from '../interfaces/payments.interface.js';
import { defaultWebhookRepository } from '../repositories/webhook.repository.js';
import { razorpayWebhookSchema } from '../validations/payments.validation.js';
import { topupLedgerIdempotencyKey } from './topup.service.js';

const CAPTURE_EVENTS = new Set(['payment.captured', 'order.paid']);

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
  const store = deps.store ?? defaultWebhookRepository;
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

            const transitioned = await store.transitionPaymentStatus({
              paymentId: paymentIdHex,
              fromStatuses: ['created', 'authorized', 'failed'],
              toStatus: 'captured',
              gatewayPaymentId: fields.paymentId,
              method: fields.method,
              session,
            });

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
