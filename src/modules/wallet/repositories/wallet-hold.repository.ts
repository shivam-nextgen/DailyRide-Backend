import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { WalletHoldStore } from '../interfaces/wallet-hold.interface.js';
import { WalletHoldModel, type WalletHoldDocument } from '../models/wallet-hold.model.js';

/** Default Mongoose repository for per-booking wallet holds (`walletHolds`). */
export const defaultWalletHoldRepository: WalletHoldStore = {
  runInTransaction,

  async findByBookingId(bookingId, session) {
    return WalletHoldModel.findOne({ bookingId: new Types.ObjectId(bookingId) })
      .session(session ?? null)
      .lean<WalletHoldDocument>()
      .exec();
  },

  async findExpiredActive(now, limit, session) {
    return WalletHoldModel.find({
      status: 'active',
      expiresAt: { $lte: now },
    })
      .sort({ expiresAt: 1, _id: 1 })
      .limit(limit)
      .session(session ?? null)
      .lean<WalletHoldDocument[]>()
      .exec();
  },

  async createHold(input, session) {
    const [created] = await WalletHoldModel.create(
      [
        {
          walletId: new Types.ObjectId(input.walletId),
          passengerId: new Types.ObjectId(input.passengerId),
          bookingId: new Types.ObjectId(input.bookingId),
          estimatedFarePaise: input.estimatedFarePaise,
          releasedPaise: 0,
          status: 'active',
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to persist wallet hold');
    return created.toObject() as unknown as WalletHoldDocument;
  },

  async updateReleasedIfUnchanged({
    bookingId,
    expectedReleasedPaise,
    nextReleasedPaise,
    markReleased,
    releasedAt,
    session,
  }) {
    const setFields: Record<string, unknown> = { releasedPaise: nextReleasedPaise };
    if (markReleased) {
      setFields['status'] = 'released';
      if (releasedAt) setFields['releasedAt'] = releasedAt;
    }
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
        releasedPaise: expectedReleasedPaise,
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },

  async markSettledIfActive({
    bookingId,
    expectedReleasedPaise,
    settledFarePaise,
    nextReleasedPaise,
    settledAt,
    releasedAt,
    session,
  }) {
    const setFields: Record<string, unknown> = {
      status: 'settled',
      settledFarePaise,
      releasedPaise: nextReleasedPaise,
      settledAt,
    };
    if (releasedAt) setFields['releasedAt'] = releasedAt;
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
        releasedPaise: expectedReleasedPaise,
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },

  async markExceptionIfActive({ bookingId, session }) {
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
      },
      { $set: { status: 'exception' } },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },
};
