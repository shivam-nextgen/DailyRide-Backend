import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { WalletTransactionType } from '@/types/enums.js';
import type { WalletLedgerStore } from '../interfaces/wallet.interface.js';
import {
  WalletModel,
  WalletTransactionModel,
  type WalletDocument,
  type WalletTransactionDocument,
} from '../models/wallet.model.js';

function deltaUpdateFor(
  type: WalletTransactionType,
  amountPaise: number,
): { guard: Record<string, unknown>; inc: Record<string, number> } {
  switch (type) {
    case 'credit':
      return {
        guard: {},
        inc: { availableBalancePaise: amountPaise, lifetimeCreditPaise: amountPaise },
      };
    case 'debit':
      return {
        guard: { availableBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: -amountPaise, lifetimeDebitPaise: amountPaise },
      };
    case 'hold':
      return {
        guard: { availableBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: -amountPaise, heldBalancePaise: amountPaise },
      };
    case 'release':
      return {
        guard: { heldBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: amountPaise, heldBalancePaise: -amountPaise },
      };
    case 'settlement':
      return {
        guard: { heldBalancePaise: { $gte: amountPaise } },
        inc: { heldBalancePaise: -amountPaise, lifetimeDebitPaise: amountPaise },
      };
  }
}

/** Default Mongoose repository for wallet balances and append-only ledger transactions. */
export const defaultWalletRepository: WalletLedgerStore = {
  runInTransaction,

  async findWalletByUserId(userId, session, ownerRole) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (ownerRole !== undefined) filter['ownerRole'] = ownerRole;
    return WalletModel.findOne(filter)
      .session(session ?? null)
      .lean<WalletDocument>()
      .exec();
  },

  async createWallet(input, session) {
    const [created] = await WalletModel.create(
      [
        {
          userId: new Types.ObjectId(input.userId),
          ownerRole: input.ownerRole,
          currency: 'INR',
          availableBalancePaise: 0,
          heldBalancePaise: 0,
          lifetimeCreditPaise: 0,
          lifetimeDebitPaise: 0,
          status: 'active',
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to create wallet');
    return created.toObject() as unknown as WalletDocument;
  },

  async applyBalanceDelta({ walletId, type, amountPaise, allowedStatuses, session }) {
    const { guard, inc } = deltaUpdateFor(type, amountPaise);
    return WalletModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(walletId),
        status: { $in: [...allowedStatuses] },
        ...guard,
      },
      { $inc: inc },
      { session, returnDocument: 'after' },
    )
      .lean<WalletDocument>()
      .exec();
  },

  async findTransactionByIdempotencyKey(idempotencyKey, session) {
    return WalletTransactionModel.findOne({ idempotencyKey })
      .session(session ?? null)
      .lean<WalletTransactionDocument>()
      .exec();
  },

  async appendTransaction(input, session) {
    const [created] = await WalletTransactionModel.create(
      [
        {
          walletId: new Types.ObjectId(input.walletId),
          userId: new Types.ObjectId(input.userId),
          ownerRole: input.ownerRole,
          type: input.type,
          source: input.source,
          amountPaise: input.amountPaise,
          availableAfterPaise: input.availableAfterPaise,
          heldAfterPaise: input.heldAfterPaise,
          referenceType: input.referenceType,
          referenceId: new Types.ObjectId(input.referenceId),
          idempotencyKey: input.idempotencyKey,
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to append wallet transaction');
    return created.toObject() as unknown as WalletTransactionDocument;
  },

  async listTransactions({ userId, limit, beforeCreatedAt, session }) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (beforeCreatedAt) filter['createdAt'] = { $lt: beforeCreatedAt };
    return WalletTransactionModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .session(session ?? null)
      .lean<WalletTransactionDocument[]>()
      .exec();
  },

  async listTransactionsForReconciliation({ walletId, maxEntries, session }) {
    return WalletTransactionModel.find({ walletId: new Types.ObjectId(walletId) })
      .sort({ createdAt: 1, _id: 1 })
      .limit(maxEntries)
      .session(session ?? null)
      .lean<WalletTransactionDocument[]>()
      .exec();
  },
};
