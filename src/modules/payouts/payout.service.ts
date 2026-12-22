import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { PayoutGateway } from '../../services/payments/razorpayx-provider.js';
import type { KycStatus, PayoutStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { DriverProfileModel } from '../driver/driver.model.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import type { WalletService, WalletView } from '../wallet/wallet.service.js';
import {
  PayoutRequestModel,
  type PayoutMethod,
  type PayoutRequestDocument,
} from './payout.model.js';

const DUPLICATE_KEY = 11000;
/** Minimum driver withdrawal: ₹100.00 (10,000 paise). */
export const MIN_PAYOUT_PAISE = 10_000;
/** Maximum single payout request: ₹1,00,000.00 (10,000,000 paise). */
export const MAX_PAYOUT_PAISE = 10_000_000;

export interface PayoutView {
  id: string;
  driverId: string;
  walletId: string;
  amountPaise: number;
  status: PayoutStatus;
  method: PayoutMethod;
  gatewayPayoutId: string | null;
  utr: string | null;
  processedBy: string | null;
  processedAt: string | null;
  remarks: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RequestPayoutResult {
  payout: PayoutView;
  wallet: WalletView;
  replayed: boolean;
}

export interface PayoutActionResult {
  payout: PayoutView;
  replayed: boolean;
}

export interface PayoutStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  getDriverKycStatus(driverId: string, session?: ClientSession): Promise<KycStatus | null>;
  findById(payoutId: string, session?: ClientSession): Promise<PayoutRequestDocument | null>;
  findByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<PayoutRequestDocument | null>;
  findByGatewayPayoutId(
    gatewayPayoutId: string,
    session?: ClientSession,
  ): Promise<PayoutRequestDocument | null>;
  createPayout(
    doc: {
      _id: Types.ObjectId;
      driverId: Types.ObjectId;
      walletId: Types.ObjectId;
      amountPaise: number;
      method: PayoutMethod;
      idempotencyKey: string;
    },
    session: ClientSession,
  ): Promise<PayoutRequestDocument>;
  transitionIfStatus(input: {
    payoutId: string;
    fromStatuses: readonly PayoutStatus[];
    toStatus: PayoutStatus;
    set?: Record<string, unknown> | undefined;
    session: ClientSession;
  }): Promise<PayoutRequestDocument | null>;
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

function toView(doc: PayoutRequestDocument): PayoutView {
  return {
    id: doc._id.toHexString(),
    driverId: doc.driverId.toHexString(),
    walletId: doc.walletId.toHexString(),
    amountPaise: doc.amountPaise,
    status: doc.status,
    method: doc.method,
    gatewayPayoutId: doc.gatewayPayoutId ?? null,
    utr: doc.utr ?? null,
    processedBy: doc.processedBy ? doc.processedBy.toHexString() : null,
    processedAt: doc.processedAt ? doc.processedAt.toISOString() : null,
    remarks: doc.remarks ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const defaultStore: PayoutStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async getDriverKycStatus(driverId, session) {
    const profile = await DriverProfileModel.findOne({ userId: new Types.ObjectId(driverId) })
      .select({ kycStatus: 1 })
      .session(session ?? null)
      .lean<{ kycStatus: KycStatus }>()
      .exec();
    return profile ? profile.kycStatus : null;
  },
  async findById(payoutId, session) {
    return PayoutRequestModel.findById(payoutId)
      .session(session ?? null)
      .lean<PayoutRequestDocument>()
      .exec();
  },
  async findByIdempotencyKey(idempotencyKey, session) {
    return PayoutRequestModel.findOne({ idempotencyKey })
      .session(session ?? null)
      .lean<PayoutRequestDocument>()
      .exec();
  },
  async findByGatewayPayoutId(gatewayPayoutId, session) {
    return PayoutRequestModel.findOne({ gatewayPayoutId })
      .session(session ?? null)
      .lean<PayoutRequestDocument>()
      .exec();
  },
  async createPayout(doc, session) {
    const [created] = await PayoutRequestModel.create([{ ...doc, status: 'requested' }], {
      session,
    });
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to persist payout request');
    return created.toObject() as unknown as PayoutRequestDocument;
  },
  async transitionIfStatus({ payoutId, fromStatuses, toStatus, set, session }) {
    return PayoutRequestModel.findOneAndUpdate(
      { _id: new Types.ObjectId(payoutId), status: { $in: [...fromStatuses] } },
      { $set: { status: toStatus, ...set } },
      { session, returnDocument: 'after' },
    )
      .lean<PayoutRequestDocument>()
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

export interface PayoutServiceDependencies {
  wallet: WalletService;
  gateway: PayoutGateway;
  store?: PayoutStore;
  clock?: Clock;
}

export interface PayoutService {
  getDriverWallet(driverId: string): Promise<WalletView>;
  requestPayout(input: {
    driverId: string;
    amountPaise: number;
    method: PayoutMethod;
    idempotencyKey: string;
  }): Promise<RequestPayoutResult>;
  approveAndInitiatePayout(input: {
    payoutId: string;
    adminId: string;
    remarks?: string | undefined;
  }): Promise<PayoutActionResult>;
  rejectPayout(input: {
    payoutId: string;
    adminId: string;
    remarks: string;
  }): Promise<PayoutActionResult>;
  handlePayoutWebhook(input: {
    gatewayPayoutId: string;
    status: 'processed' | 'failed';
    utr?: string | undefined;
    remarks?: string | undefined;
  }): Promise<PayoutActionResult>;
}

/**
 * Manages driver payout lifecycle with hold-on-request, KYC eligibility gate, manual Admin
 * approval (default policy), RazorpayX initiation, idempotent webhook reconciliation, and
 * single-shot failure compensation releasing held funds back to the driver's wallet.
 */
export function createPayoutService(deps: PayoutServiceDependencies): PayoutService {
  const { wallet, gateway } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  async function compensateFailedPayout(
    payoutId: string,
    remarks: string,
    now: Date,
  ): Promise<PayoutActionResult> {
    return store.runInTransaction(async (session) => {
      const updated = await store.transitionIfStatus({
        payoutId,
        fromStatuses: ['requested', 'approved', 'processing'],
        toStatus: 'failed',
        set: { processedAt: now, remarks: remarks.slice(0, 500) },
        session,
      });
      if (!updated) {
        const existing = await store.findById(payoutId, session);
        if (!existing) throw new AppError('NOT_FOUND', 'Payout request not found');
        return { payout: toView(existing), replayed: true };
      }

      await wallet.recordLedgerEntry({
        userId: updated.driverId.toHexString(),
        ownerRole: 'driver',
        type: 'release',
        source: 'payout',
        amountPaise: updated.amountPaise,
        referenceType: 'payout',
        referenceId: payoutId,
        idempotencyKey: `payout_release:${payoutId}`,
        description: 'Payout failed — held funds restored',
        session,
      });
      await store.insertOutboxEventIdempotent(
        {
          eventType: 'payout.failed',
          aggregateType: 'payout',
          aggregateId: payoutId,
          dedupeKey: `payout.failed:${payoutId}`,
          payload: {
            payoutId,
            driverId: updated.driverId.toHexString(),
            amountPaise: updated.amountPaise,
            remarks,
          },
        },
        session,
      );
      return { payout: toView(updated), replayed: false };
    });
  }

  return {
    async getDriverWallet(driverId) {
      assertObjectId(driverId, 'driverId');
      return wallet.getOrCreateWallet({ userId: driverId, ownerRole: 'driver' });
    },

    async requestPayout(input) {
      assertObjectId(input.driverId, 'driverId');
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
      if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise < MIN_PAYOUT_PAISE) {
        throw new AppError(
          'PAYOUT_BELOW_MINIMUM',
          `Minimum payout amount is ${String(MIN_PAYOUT_PAISE)} paise`,
        );
      }
      if (input.amountPaise > MAX_PAYOUT_PAISE) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Maximum single payout is ${String(MAX_PAYOUT_PAISE)} paise`,
        );
      }

      try {
        return await store.runInTransaction(async (session) => {
          const existing = await store.findByIdempotencyKey(idempotencyKey, session);
          if (existing) {
            if (
              existing.driverId.toHexString() !== input.driverId ||
              existing.amountPaise !== input.amountPaise ||
              existing.method !== input.method
            ) {
              throw new AppError(
                'CONFLICT',
                'Idempotency key already used with different payout parameters',
              );
            }
            const currentWallet = await wallet.getOrCreateWallet({
              userId: input.driverId,
              ownerRole: 'driver',
              session,
            });
            return { payout: toView(existing), wallet: currentWallet, replayed: true };
          }

          const kycStatus = await store.getDriverKycStatus(input.driverId, session);
          if (kycStatus !== 'approved') {
            throw new AppError('KYC_NOT_APPROVED', 'Driver KYC must be approved to request payout');
          }

          const payoutObjectId = new Types.ObjectId();
          const payoutId = payoutObjectId.toHexString();

          // Atomically hold funds inside the same transaction so concurrent withdrawals cannot overdraw.
          const held = await wallet.recordLedgerEntry({
            userId: input.driverId,
            ownerRole: 'driver',
            type: 'hold',
            source: 'payout',
            amountPaise: input.amountPaise,
            referenceType: 'payout',
            referenceId: payoutId,
            idempotencyKey: `payout_hold:${payoutId}`,
            description: 'Funds held for driver payout request',
            session,
          });

          const created = await store.createPayout(
            {
              _id: payoutObjectId,
              driverId: new Types.ObjectId(input.driverId),
              walletId: new Types.ObjectId(held.wallet.id),
              amountPaise: input.amountPaise,
              method: input.method,
              idempotencyKey,
            },
            session,
          );

          await store.insertOutboxEventIdempotent(
            {
              eventType: 'payout.requested',
              aggregateType: 'payout',
              aggregateId: payoutId,
              dedupeKey: `payout.requested:${payoutId}`,
              payload: {
                payoutId,
                driverId: input.driverId,
                amountPaise: input.amountPaise,
                method: input.method,
              },
            },
            session,
          );

          return { payout: toView(created), wallet: held.wallet, replayed: false };
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          const raced = await store.findByIdempotencyKey(idempotencyKey);
          if (
            raced &&
            raced.driverId.toHexString() === input.driverId &&
            raced.amountPaise === input.amountPaise &&
            raced.method === input.method
          ) {
            const currentWallet = await wallet.getOrCreateWallet({
              userId: input.driverId,
              ownerRole: 'driver',
            });
            return { payout: toView(raced), wallet: currentWallet, replayed: true };
          }
          throw new AppError('CONFLICT', 'Payout request conflict for this idempotency key', {
            cause: error,
          });
        }
        throw error;
      }
    },

    async approveAndInitiatePayout(input) {
      assertObjectId(input.payoutId, 'payoutId');
      assertObjectId(input.adminId, 'adminId');
      const now = clock.now();

      // Step 1: Atomically lock payout requested -> processing so two admins never double-initiate.
      const locked = await store.runInTransaction(async (session) => {
        const updated = await store.transitionIfStatus({
          payoutId: input.payoutId,
          fromStatuses: ['requested'],
          toStatus: 'processing',
          set: {
            processedBy: new Types.ObjectId(input.adminId),
            processedAt: now,
            ...(input.remarks ? { remarks: input.remarks } : {}),
          },
          session,
        });
        if (!updated) {
          const existing = await store.findById(input.payoutId, session);
          if (!existing) throw new AppError('NOT_FOUND', 'Payout request not found');
          if (existing.status === 'processing' || existing.status === 'paid') {
            return { doc: existing, replayed: true };
          }
          throw new AppError(
            'CONFLICT',
            `Payout cannot be approved from status "${existing.status}"`,
          );
        }
        return { doc: updated, replayed: false };
      });

      if (locked.replayed) {
        return { payout: toView(locked.doc), replayed: true };
      }

      // Step 2: Invoke external RazorpayX API outside the DB transaction.
      let gatewayResult;
      try {
        gatewayResult = await gateway.createPayout({
          payoutId: input.payoutId,
          driverId: locked.doc.driverId.toHexString(),
          amountPaise: locked.doc.amountPaise,
          currency: 'INR',
          method: locked.doc.method,
          idempotencyKey: locked.doc.idempotencyKey,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'RazorpayX initiation failed';
        return compensateFailedPayout(input.payoutId, reason, clock.now());
      }

      if (gatewayResult.status === 'failed') {
        return compensateFailedPayout(input.payoutId, 'Gateway rejected payout', clock.now());
      }

      // Step 3: Save gatewayPayoutId (or settle immediately if synchronously processed).
      const finalized = await store.runInTransaction(async (session) => {
        const saved = await store.transitionIfStatus({
          payoutId: input.payoutId,
          fromStatuses: ['processing'],
          toStatus: gatewayResult.status === 'processed' ? 'paid' : 'processing',
          set: {
            gatewayPayoutId: gatewayResult.gatewayPayoutId,
            ...(gatewayResult.utr ? { utr: gatewayResult.utr } : {}),
          },
          session,
        });
        if (!saved) {
          const latest = await store.findById(input.payoutId, session);
          if (!latest) throw new AppError('NOT_FOUND', 'Payout request not found');
          return latest;
        }
        if (gatewayResult.status === 'processed') {
          await wallet.recordLedgerEntry({
            userId: saved.driverId.toHexString(),
            ownerRole: 'driver',
            type: 'settlement',
            source: 'payout',
            amountPaise: saved.amountPaise,
            referenceType: 'payout',
            referenceId: input.payoutId,
            idempotencyKey: `payout_settle:${input.payoutId}`,
            description: 'Driver payout settled',
            session,
          });
          await store.insertOutboxEventIdempotent(
            {
              eventType: 'payout.paid',
              aggregateType: 'payout',
              aggregateId: input.payoutId,
              dedupeKey: `payout.paid:${input.payoutId}`,
              payload: {
                payoutId: input.payoutId,
                driverId: saved.driverId.toHexString(),
                amountPaise: saved.amountPaise,
                gatewayPayoutId: gatewayResult.gatewayPayoutId,
                ...(gatewayResult.utr ? { utr: gatewayResult.utr } : {}),
              },
            },
            session,
          );
        }
        return saved;
      });

      return { payout: toView(finalized), replayed: false };
    },

    async rejectPayout(input) {
      assertObjectId(input.payoutId, 'payoutId');
      assertObjectId(input.adminId, 'adminId');
      const remarks = input.remarks.trim();
      if (remarks.length < 3 || remarks.length > 500) {
        throw new AppError('VALIDATION_ERROR', 'Rejection remarks must be 3 to 500 characters');
      }
      const now = clock.now();

      return store.runInTransaction(async (session) => {
        const updated = await store.transitionIfStatus({
          payoutId: input.payoutId,
          fromStatuses: ['requested'],
          toStatus: 'rejected',
          set: {
            processedBy: new Types.ObjectId(input.adminId),
            processedAt: now,
            remarks,
          },
          session,
        });
        if (!updated) {
          const existing = await store.findById(input.payoutId, session);
          if (!existing) throw new AppError('NOT_FOUND', 'Payout request not found');
          if (existing.status === 'rejected') {
            return { payout: toView(existing), replayed: true };
          }
          throw new AppError(
            'CONFLICT',
            `Payout cannot be rejected from status "${existing.status}"`,
          );
        }

        await wallet.recordLedgerEntry({
          userId: updated.driverId.toHexString(),
          ownerRole: 'driver',
          type: 'release',
          source: 'payout',
          amountPaise: updated.amountPaise,
          referenceType: 'payout',
          referenceId: input.payoutId,
          idempotencyKey: `payout_release:${input.payoutId}`,
          description: `Payout rejected: ${remarks}`,
          session,
        });
        await store.insertOutboxEventIdempotent(
          {
            eventType: 'payout.rejected',
            aggregateType: 'payout',
            aggregateId: input.payoutId,
            dedupeKey: `payout.rejected:${input.payoutId}`,
            payload: {
              payoutId: input.payoutId,
              driverId: updated.driverId.toHexString(),
              amountPaise: updated.amountPaise,
              remarks,
            },
          },
          session,
        );
        return { payout: toView(updated), replayed: false };
      });
    },

    async handlePayoutWebhook(input) {
      const gatewayPayoutId = input.gatewayPayoutId.trim();
      if (!gatewayPayoutId) {
        throw new AppError('VALIDATION_ERROR', 'gatewayPayoutId is required');
      }
      const now = clock.now();

      const found = await store.findByGatewayPayoutId(gatewayPayoutId);
      if (!found) {
        throw new AppError('NOT_FOUND', 'Payout not found for gatewayPayoutId');
      }
      const payoutId = found._id.toHexString();

      if (input.status === 'failed') {
        // Out-of-order guard: never downgrade `paid` to `failed`.
        if (found.status === 'paid') {
          return { payout: toView(found), replayed: true };
        }
        return compensateFailedPayout(
          payoutId,
          input.remarks ?? 'Payout failed via gateway webhook',
          now,
        );
      }

      return store.runInTransaction(async (session) => {
        const updated = await store.transitionIfStatus({
          payoutId,
          fromStatuses: ['processing'],
          toStatus: 'paid',
          set: {
            processedAt: now,
            ...(input.utr ? { utr: input.utr } : {}),
          },
          session,
        });
        if (!updated) {
          const latest = await store.findById(payoutId, session);
          if (!latest) throw new AppError('NOT_FOUND', 'Payout request not found');
          return { payout: toView(latest), replayed: true };
        }

        await wallet.recordLedgerEntry({
          userId: updated.driverId.toHexString(),
          ownerRole: 'driver',
          type: 'settlement',
          source: 'payout',
          amountPaise: updated.amountPaise,
          referenceType: 'payout',
          referenceId: payoutId,
          idempotencyKey: `payout_settle:${payoutId}`,
          description: 'Driver payout settled via gateway webhook',
          session,
        });
        await store.insertOutboxEventIdempotent(
          {
            eventType: 'payout.paid',
            aggregateType: 'payout',
            aggregateId: payoutId,
            dedupeKey: `payout.paid:${payoutId}`,
            payload: {
              payoutId,
              driverId: updated.driverId.toHexString(),
              amountPaise: updated.amountPaise,
              gatewayPayoutId,
              ...(input.utr ? { utr: input.utr } : {}),
            },
          },
          session,
        );
        return { payout: toView(updated), replayed: false };
      });
    },
  };
}
