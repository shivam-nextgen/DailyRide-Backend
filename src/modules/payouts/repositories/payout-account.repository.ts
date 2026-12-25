import { Types } from 'mongoose';
import type { PayoutAccountRepository } from '../interfaces/payouts.interface.js';
import {
  DriverPayoutAccountModel,
  type DriverPayoutAccountDocument,
} from '../models/payout-account.model.js';

/** Default Mongoose repository for driver payout destinations (`driverPayoutAccounts`). */
export const defaultPayoutAccountRepository: PayoutAccountRepository = {
  async findByDriverId(driverId) {
    return (await DriverPayoutAccountModel.findOne({
      driverId: new Types.ObjectId(driverId),
    }).lean()) as unknown as DriverPayoutAccountDocument | null;
  },

  async upsertByDriverId(driverId, set, unset) {
    return (await DriverPayoutAccountModel.findOneAndUpdate(
      { driverId: new Types.ObjectId(driverId) },
      { $set: set, $unset: unset },
      { upsert: true, returnDocument: 'after' },
    ).lean()) as unknown as DriverPayoutAccountDocument | null;
  },
};
