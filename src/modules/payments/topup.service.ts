import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { PaymentGateway } from '../../services/payments/razorpay-provider.js';
import type { Currency, GatewayPaymentStatus } from '../../types/enums.js';
import type { WalletService, WalletView } from '../wallet/wallet.service.js';
import { PaymentModel, type PaymentDocument } from './payment.model.js';

const DUPLICATE_KEY = 11000;
/** Minimum wallet top-up: ₹10.00 (1,000 paise). */
export const MIN_TOPUP_PAISE = 1_000;
/** Maximum single wallet top-up: ₹50,000.00 (5,000,000 paise). */
export const MAX_TOPUP_PAISE = 5_000_000;

export interface PaymentView {
  id: string;
  userId: string;
  purpose: 'wallet_topup' | 'other';
  gateway: 'razorpay';
  gatewayOrderId: string | null;
  gatewayPaymentId: string | null;
  amountPaise: number;
  currency: Currency;
  status: GatewayPaymentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTopupOrderInput {
  userId: string;
  amountPaise: number;
  idempotencyKey: string;
}

export interface CreateTopupOrderResult {
  payment: PaymentView;
  checkout: {
    keyId: string;
    orderId: string;
    amountPaise: number;
    currency: Currency;
  };
  replayed: boolean;
}

export interface VerifyTopupCheckoutInput {
  userId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  signature: string;
  session?: ClientSession | undefined;
}

export interface VerifyTopupCheckoutResult {
  payment: PaymentView;
  wallet: WalletView;
  replayed: boolean;
}

export interface PaymentStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  findOwnedByOrderId(
    userId: string,
    gatewayOrderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  createPendingTopup(input: {
    userId: string;
    amountPaise: number;
    currency: Currency;
    gatewayOrderId: string;
    idempotencyKey: string;
    rawResponseRedacted: Record<string, unknown>;
  }): Promise<PaymentDocument>;
  markCapturedIfPending(input: {
    paymentId: string;
    gatewayPaymentId: string;
    session: ClientSession;
  }): Promise<PaymentDocument | null>;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function assertIdempotencyKey(raw: string): string {
  const key = raw.trim();
  if (key.length < 8 || key.length > 128) {
    throw new AppError('VALIDATION_ERROR', 'idempotencyKey must be between 8 and 128 characters');
  }
  return key;
}

/** Deterministic ledger idempotency key shared by F03 checkout verify and F04 webhook capture. */
export function topupLedgerIdempotencyKey(paymentId: string): string {
  return `topup:${paymentId}`;
}

function toView(doc: PaymentDocument): PaymentView {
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

const defaultStore: PaymentStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async findByIdempotencyKey(idempotencyKey, session) {
    return PaymentModel.findOne({ idempotencyKey })
      .session(session ?? null)
      .lean<PaymentDocument>()
      .exec();
  },

  async findOwnedByOrderId(userId, gatewayOrderId, session) {
    return PaymentModel.findOne({
      userId: new Types.ObjectId(userId),
      gatewayOrderId,
      purpose: 'wallet_topup',
    })
      .session(session ?? null)
      .lean<PaymentDocument>()
      .exec();
  },

  async createPendingTopup(input) {
    const created = await PaymentModel.create({
      userId: new Types.ObjectId(input.userId),
      purpose: 'wallet_topup',
      gateway: 'razorpay',
      gatewayOrderId: input.gatewayOrderId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      status: 'created',
      idempotencyKey: input.idempotencyKey,
      rawResponseRedacted: input.rawResponseRedacted,
    });
    return created.toObject() as unknown as PaymentDocument;
  },

  async markCapturedIfPending({ paymentId, gatewayPaymentId, session }) {
    return PaymentModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(paymentId),
        status: { $in: ['created', 'authorized'] },
      },
      {
        $set: {
          status: 'captured',
          gatewayPaymentId,
        },
      },
      { session, returnDocument: 'after' },
    )
      .lean<PaymentDocument>()
      .exec();
  },
};

export interface TopupServiceDependencies {
  gateway: PaymentGateway;
  wallet: WalletService;
  store?: PaymentStore;
}

export interface TopupService {
  createTopupOrder(input: CreateTopupOrderInput): Promise<CreateTopupOrderResult>;
  verifyTopupCheckout(input: VerifyTopupCheckoutInput): Promise<VerifyTopupCheckoutResult>;
}

/**
 * Handles Razorpay wallet top-up order creation and constant-time checkout signature verification.
 * Shares the deterministic ledger key `topup:<paymentId>` with F04 webhook capture so concurrent
 * verify + webhook delivery never credits a passenger wallet twice.
 */
export function createTopupService(deps: TopupServiceDependencies): TopupService {
  const { gateway, wallet } = deps;
  const store = deps.store ?? defaultStore;

  function toOrderResult(payment: PaymentDocument, replayed: boolean): CreateTopupOrderResult {
    if (!payment.gatewayOrderId) {
      throw new AppError('INTERNAL_ERROR', 'Top-up payment record is missing gatewayOrderId');
    }
    return {
      payment: toView(payment),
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
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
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
          return { payment: toView(current), wallet: existingWallet, replayed: true };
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
          payment: toView(updated),
          wallet: ledger.wallet,
          replayed: ledger.replayed,
        };
      }, input.session);
    },
  };
}
