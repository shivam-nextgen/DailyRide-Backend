import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import type { PaymentStore } from '../interfaces/payments.interface.js';
import { PaymentModel, type PaymentDocument } from '../models/payment.model.js';

/** Default Mongoose repository for payment orders and captures (`payments`). */
export const defaultPaymentRepository: PaymentStore = {
  runInTransaction,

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
