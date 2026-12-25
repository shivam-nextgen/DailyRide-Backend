import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import type { DriverRepository } from '../interfaces/driver.interface.js';
import { DriverProfileModel, type DriverProfileDocument } from '../models/driver.model.js';

/** Creates the Mongoose-backed repository for driver KYC profiles. */
export function createDriverRepository(): DriverRepository {
  return {
    runInTransaction,

    async findByUserId(userId) {
      return (await DriverProfileModel.findOne({
        userId: new Types.ObjectId(userId),
      }).lean()) as unknown as DriverProfileDocument | null;
    },

    async createProfile(userId) {
      const created = await DriverProfileModel.create({
        userId,
        kycStatus: 'incomplete',
        totalRides: 0,
        totalEarningsPaise: 0,
        cancellationStrikeCount: 0,
      });
      return created.toObject() as unknown as DriverProfileDocument;
    },

    async transitionKycAtomically({ driverId, allowedFrom, set, unset, session }) {
      return (await DriverProfileModel.findOneAndUpdate(
        {
          userId: driverId,
          kycStatus: { $in: allowedFrom },
        },
        {
          $set: set,
          ...(unset && Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        },
        { session, returnDocument: 'before' },
      ).lean()) as unknown as DriverProfileDocument | null;
    },

    async findKycStatusOnly(driverId, session) {
      return DriverProfileModel.findOne({ userId: driverId })
        .session(session ?? null)
        .select('kycStatus')
        .lean();
    },

    async findByIdLean(profileId, session) {
      return (await DriverProfileModel.findOne({ _id: profileId })
        .session(session ?? null)
        .lean()) as unknown as DriverProfileDocument | null;
    },
  };
}
