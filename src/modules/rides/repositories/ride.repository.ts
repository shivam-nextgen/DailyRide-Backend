import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { toSkipLimit } from '@/utils/pagination.js';
import { OVERLAP_BLOCKING_RIDE_STATUSES } from '../helpers/ride-status.helper.js';
import type { RideRepository } from '../interfaces/rides.interface.js';
import { RideModel, type RideDocument } from '../models/ride.model.js';

/** Creates the Mongoose-backed repository for published commute rides. */
export function createRideRepository(): RideRepository {
  return {
    async hasOverlappingRide({ driverId, startsAt, endsAt, excludeRideId }) {
      const conflict = await RideModel.exists({
        driverId: new Types.ObjectId(driverId),
        ...(excludeRideId ? { _id: { $ne: new Types.ObjectId(excludeRideId) } } : {}),
        status: { $in: OVERLAP_BLOCKING_RIDE_STATUSES },
        departureAt: { $lt: endsAt },
        expectedEndAt: { $gt: startsAt },
      });
      return conflict !== null;
    },

    async create(ride) {
      return runInTransaction(async (session) => {
        const overlap = await RideModel.exists({
          driverId: ride.driverId,
          status: { $in: OVERLAP_BLOCKING_RIDE_STATUSES },
          departureAt: { $lt: ride.expectedEndAt },
          expectedEndAt: { $gt: ride.departureAt },
        }).session(session);
        if (overlap) {
          throw new AppError(
            'CONFLICT',
            'You already have another active ride overlapping this time window.',
          );
        }
        const [created] = await RideModel.create([ride], { session });
        if (!created) throw new Error('Ride was not created');
        return created.toObject() as unknown as RideDocument;
      });
    },

    async findOwnedById(driverId, rideId) {
      return (await RideModel.findOne({
        _id: rideId,
        driverId: new Types.ObjectId(driverId),
      }).lean()) as unknown as RideDocument | null;
    },

    async listByDriver({ driverId, status, page }) {
      const { skip, limit } = toSkipLimit(page);
      const filter = {
        driverId: new Types.ObjectId(driverId),
        ...(status ? { status } : {}),
      };
      const [docs, total] = await Promise.all([
        RideModel.find(filter)
          .sort({ departureAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<RideDocument[]>,
        RideModel.countDocuments(filter),
      ]);
      return { docs, total };
    },

    async updateOwnedIfStatus({ driverId, rideId, allowedStatuses, set }) {
      return (await RideModel.findOneAndUpdate(
        {
          _id: rideId,
          driverId: new Types.ObjectId(driverId),
          status: { $in: allowedStatuses },
        },
        { $set: set },
        { returnDocument: 'after' },
      ).lean()) as unknown as RideDocument | null;
    },
  };
}
