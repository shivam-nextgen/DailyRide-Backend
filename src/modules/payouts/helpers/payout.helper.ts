import type { ClientSession } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import type { WalletService } from '@/modules/wallet/index.js';
import type {
  PayoutActionResult,
  PayoutDto,
  PayoutStore,
} from '../interfaces/payouts.interface.js';
import type { PayoutRequestDocument } from '../models/payout.model.js';

/** Converts a Mongoose `PayoutRequestDocument` into a public `PayoutDto`. */
export function toPayoutDto(doc: PayoutRequestDocument): PayoutDto {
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

/**
 * Records the settlement ledger entry and `payout.paid` outbox event inside an active
 * transaction when a payout reaches the terminal `paid` state.
 */
export async function recordPayoutSettled(input: {
  payout: PayoutRequestDocument;
  payoutId: string;
  gatewayPayoutId: string;
  utr?: string | undefined;
  description: string;
  wallet: Pick<WalletService, 'recordLedgerEntry'>;
  store: PayoutStore;
  session: ClientSession;
}): Promise<void> {
  const { payout, payoutId, gatewayPayoutId, utr, description, wallet, store, session } = input;
  await wallet.recordLedgerEntry({
    userId: payout.driverId.toHexString(),
    ownerRole: 'driver',
    type: 'settlement',
    source: 'payout',
    amountPaise: payout.amountPaise,
    referenceType: 'payout',
    referenceId: payoutId,
    idempotencyKey: `payout_settle:${payoutId}`,
    description,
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
        driverId: payout.driverId.toHexString(),
        amountPaise: payout.amountPaise,
        gatewayPayoutId,
        ...(utr ? { utr } : {}),
      },
    },
    session,
  );
}

/**
 * Atomically transitions an unfinished payout to `failed`, restores held wallet funds via an
 * idempotent release ledger entry, and emits `payout.failed` outbox event once.
 */
export function compensateFailedPayout(input: {
  payoutId: string;
  remarks: string;
  now: Date;
  wallet: Pick<WalletService, 'recordLedgerEntry'>;
  store: PayoutStore;
}): Promise<PayoutActionResult> {
  const { payoutId, remarks, now, wallet, store } = input;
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
      return { payout: toPayoutDto(existing), replayed: true };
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
    return { payout: toPayoutDto(updated), replayed: false };
  });
}
