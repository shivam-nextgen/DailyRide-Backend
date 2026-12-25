import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { assertIdempotencyKey } from '@/utils/validation.js';
import {
  MAX_TOPUP_PAISE,
  MIN_TOPUP_PAISE,
  type CreateTopupOrderResult,
  type PaymentDto,
  type TopupService,
  type TopupServiceDependencies,
} from '../interfaces/payments.interface.js';
import type { PaymentDocument } from '../models/payment.model.js';
import { defaultPaymentRepository } from '../repositories/payment.repository.js';

export { MAX_TOPUP_PAISE, MIN_TOPUP_PAISE };

/** Deterministic ledger idempotency key shared by checkout verify and webhook capture. */
export function topupLedgerIdempotencyKey(paymentId: string): string {
  return `topup:${paymentId}`;
}

function toDto(doc: PaymentDocument): PaymentDto {
  return {
    id: doc._id.toHexString(),
    userId: doc.userId.toHexString(),
    purpose: doc.purpose,
    gateway: doc.gateway,
    gatewayOrderId: doc.gatewayOrderId ?? null,
    gatewayPaymentId: doc.gatewayPaymentId ?? null,
    amountPaise: doc.amountPaise,
    currency: doc.currency,
    status: doc.status,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/**
 * Handles Razorpay wallet top-up order creation and constant-time checkout signature verification.
 * Shares the deterministic ledger key `topup:<paymentId>` with webhook capture so concurrent
 * verify + webhook delivery never credits a passenger wallet twice.
 */
export function createTopupService(deps: TopupServiceDependencies): TopupService {
  const { gateway, wallet } = deps;
  const store = deps.store ?? defaultPaymentRepository;

  function toOrderResult(payment: PaymentDocument, replayed: boolean): CreateTopupOrderResult {
    if (!payment.gatewayOrderId) {
      throw new AppError('INTERNAL_ERROR', 'Top-up payment record is missing gatewayOrderId');
    }
    return {
      payment: toDto(payment),
      checkout: {
        keyId: gateway.keyId,
        orderId: payment.gatewayOrderId,
        amountPaise: payment.amountPaise,
        currency: payment.currency,
      },
      replayed,
    };
  }

  return {
    async createTopupOrder(input) {
      assertObjectId(input.userId, 'userId');
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey, 8);
      if (
        !Number.isSafeInteger(input.amountPaise) ||
        input.amountPaise < MIN_TOPUP_PAISE ||
        input.amountPaise > MAX_TOPUP_PAISE
      ) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Top-up amount must be integer paise between ${String(MIN_TOPUP_PAISE)} and ${String(MAX_TOPUP_PAISE)}`,
        );
      }

      const existing = await store.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (
          existing.userId.toHexString() !== input.userId ||
          existing.purpose !== 'wallet_topup' ||
          existing.amountPaise !== input.amountPaise
        ) {
          throw new AppError(
            'CONFLICT',
            'Idempotency key already used with different top-up parameters',
          );
        }
        return toOrderResult(existing, true);
      }

      const receipt = `topup_${idempotencyKey}`.slice(0, 40);
      const order = await gateway.createOrder({
        amountPaise: input.amountPaise,
        currency: 'INR',
        receipt,
        notes: {
          purpose: 'wallet_topup',
          userId: input.userId,
        },
      });

      try {
        const created = await store.createPendingTopup({
          userId: input.userId,
          amountPaise: order.amountPaise,
          currency: order.currency,
          gatewayOrderId: order.gatewayOrderId,
          idempotencyKey,
          rawResponseRedacted: order.rawResponseRedacted,
        });
        return toOrderResult(created, false);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          const raced = await store.findByIdempotencyKey(idempotencyKey);
          if (
            raced &&
            raced.userId.toHexString() === input.userId &&
            raced.purpose === 'wallet_topup' &&
            raced.amountPaise === input.amountPaise
          ) {
            return toOrderResult(raced, true);
          }
          throw new AppError('CONFLICT', 'Top-up order conflict for this idempotency key', {
            cause: error,
          });
        }
        throw error;
      }
    },

    async verifyTopupCheckout(input) {
      assertObjectId(input.userId, 'userId');
      const orderId = input.gatewayOrderId.trim();
      const paymentId = input.gatewayPaymentId.trim();
      const signature = input.signature.trim();
      if (!orderId || !paymentId || !signature) {
        throw new AppError('VALIDATION_ERROR', 'Order ID, payment ID and signature are required');
      }

      const owned = await store.findOwnedByOrderId(input.userId, orderId);
      if (!owned) {
        throw new AppError('NOT_FOUND', 'Top-up order not found');
      }

      const valid = gateway.verifyCheckoutSignature({
        gatewayOrderId: orderId,
        gatewayPaymentId: paymentId,
        signature,
      });
      if (!valid) {
        throw new AppError('SIGNATURE_INVALID', 'Invalid payment signature');
      }

      return store.runInTransaction(async (session) => {
        const current = await store.findOwnedByOrderId(input.userId, orderId, session);
        if (!current) {
          throw new AppError('NOT_FOUND', 'Top-up order not found');
        }

        if (current.status === 'captured') {
          if (current.gatewayPaymentId && current.gatewayPaymentId !== paymentId) {
            throw new AppError(
              'CONFLICT',
              'Top-up order was already captured with a different payment ID',
            );
          }
          const existingWallet = await wallet.getOrCreateWallet({
            userId: input.userId,
            ownerRole: 'passenger',
            session,
          });
          return { payment: toDto(current), wallet: existingWallet, replayed: true };
        }

        const updated = await store.markCapturedIfPending({
          paymentId: current._id.toHexString(),
          gatewayPaymentId: paymentId,
          session,
        });
        if (!updated) {
          throw new AppError('CONFLICT', 'Top-up order cannot be captured in its current state');
        }

        const ledger = await wallet.recordLedgerEntry({
          userId: input.userId,
          ownerRole: 'passenger',
          type: 'credit',
          source: 'razorpay_topup',
          amountPaise: updated.amountPaise,
          referenceType: 'payment',
          referenceId: updated._id.toHexString(),
          idempotencyKey: topupLedgerIdempotencyKey(updated._id.toHexString()),
          description: 'Wallet top-up via Razorpay',
          session,
        });

        return {
          payment: toDto(updated),
          wallet: ledger.wallet,
          replayed: ledger.replayed,
        };
      }, input.session);
    },
  };
}
