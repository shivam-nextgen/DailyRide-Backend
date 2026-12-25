import { Types } from 'mongoose';
import { insertOutboxEventIdempotent, runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { DriverProfileModel } from '@/modules/driver/driver.model.js';
import { OutboxEventModel } from '@/modules/payments/index.js';
import type { KycStatus } from '@/types/enums.js';
import type { PayoutStore } from '../interfaces/payouts.interface.js';
import { PayoutRequestModel, type PayoutRequestDocument } from '../models/payout.model.js';

/** Default Mongoose repository for driver payout requests (`payoutRequests`). */
export const defaultPayoutRepository: PayoutStore = {
  runInTransaction,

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
    await insertOutboxEventIdempotent(OutboxEventModel, input, session);
  },
};
