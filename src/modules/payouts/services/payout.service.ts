import { Types } from 'mongoose';
import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { assertIdempotencyKey } from '@/utils/validation.js';
import {
  compensateFailedPayout,
  recordPayoutSettled,
  toPayoutDto,
} from '../helpers/payout.helper.js';
import {
  MAX_PAYOUT_PAISE,
  MIN_PAYOUT_PAISE,
  type PayoutService,
  type PayoutServiceDependencies,
} from '../interfaces/payouts.interface.js';
import { defaultPayoutRepository } from '../repositories/payout.repository.js';

export { MAX_PAYOUT_PAISE, MIN_PAYOUT_PAISE };

/**
 * Manages driver payout lifecycle with hold-on-request, KYC eligibility gate, manual Admin
 * approval, RazorpayX initiation, idempotent webhook reconciliation, and single-shot failure
 * compensation releasing held funds back to the driver's wallet.
 */
export function createPayoutService(deps: PayoutServiceDependencies): PayoutService {
  const { wallet, gateway } = deps;
  const store = deps.store ?? defaultPayoutRepository;
  const clock = deps.clock ?? systemClock;

  return {
    async getDriverWallet(driverId) {
      assertObjectId(driverId, 'driverId');
      return wallet.getOrCreateWallet({ userId: driverId, ownerRole: 'driver' });
    },

    async requestPayout(input) {
      assertObjectId(input.driverId, 'driverId');
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey, 8);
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
            return { payout: toPayoutDto(existing), wallet: currentWallet, replayed: true };
          }

          const kycStatus = await store.getDriverKycStatus(input.driverId, session);
          if (kycStatus !== 'approved') {
            throw new AppError('KYC_NOT_APPROVED', 'Driver KYC must be approved to request payout');
          }

          const payoutObjectId = new Types.ObjectId();
          const payoutId = payoutObjectId.toHexString();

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

          return { payout: toPayoutDto(created), wallet: held.wallet, replayed: false };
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
            return { payout: toPayoutDto(raced), wallet: currentWallet, replayed: true };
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
        return { payout: toPayoutDto(locked.doc), replayed: true };
      }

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
        return compensateFailedPayout({
          payoutId: input.payoutId,
          remarks: reason,
          now: clock.now(),
          wallet,
          store,
        });
      }

      if (gatewayResult.status === 'failed') {
        return compensateFailedPayout({
          payoutId: input.payoutId,
          remarks: 'Gateway rejected payout',
          now: clock.now(),
          wallet,
          store,
        });
      }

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
          await recordPayoutSettled({
            payout: saved,
            payoutId: input.payoutId,
            gatewayPayoutId: gatewayResult.gatewayPayoutId,
            utr: gatewayResult.utr,
            description: 'Driver payout settled',
            wallet,
            store,
            session,
          });
        }
        return saved;
      });

      return { payout: toPayoutDto(finalized), replayed: false };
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
            return { payout: toPayoutDto(existing), replayed: true };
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
        return { payout: toPayoutDto(updated), replayed: false };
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
        if (found.status === 'paid') {
          return { payout: toPayoutDto(found), replayed: true };
        }
        return compensateFailedPayout({
          payoutId,
          remarks: input.remarks ?? 'Payout failed via gateway webhook',
          now,
          wallet,
          store,
        });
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
          return { payout: toPayoutDto(latest), replayed: true };
        }

        await recordPayoutSettled({
          payout: updated,
          payoutId,
          gatewayPayoutId,
          utr: input.utr,
          description: 'Driver payout settled via gateway webhook',
          wallet,
          store,
          session,
        });
        return { payout: toPayoutDto(updated), replayed: false };
      });
    },
  };
}
