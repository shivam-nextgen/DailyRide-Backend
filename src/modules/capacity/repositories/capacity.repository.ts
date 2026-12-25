import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { MAX_BINS_PER_RIDE } from '../helpers/segment-bins.helper.js';
import type { CapacityRepository } from '../interfaces/capacity.interface.js';
import {
  CapacityReservationModel,
  RideCapacitySegmentModel,
  type CapacityReservationDocument,
  type RideCapacitySegmentDocument,
} from '../models/capacity.model.js';

/** Creates the Mongoose-backed repository for ride segment bins and booking reservations. */
export function createCapacityRepository(): CapacityRepository {
  return {
    runInTransaction,

    async listSegments(rideId, session) {
      return RideCapacitySegmentModel.find({ rideId: new Types.ObjectId(rideId) })
        .sort({ segmentIndex: 1 })
        .limit(MAX_BINS_PER_RIDE)
        .session(session ?? null)
        .lean<RideCapacitySegmentDocument[]>()
        .exec();
    },

    async listSegmentsByRideIds(rideIds, session) {
      if (rideIds.length === 0) return [];
      const objectIds = rideIds.map((id) => new Types.ObjectId(id));
      return RideCapacitySegmentModel.find({ rideId: { $in: objectIds } })
        .sort({ rideId: 1, segmentIndex: 1 })
        .limit(objectIds.length * MAX_BINS_PER_RIDE)
        .session(session ?? null)
        .lean<RideCapacitySegmentDocument[]>()
        .exec();
    },

    async insertSegments(rideId, bins, session) {
      const rideObjectId = new Types.ObjectId(rideId);
      const docs = bins.map((bin) => ({
        rideId: rideObjectId,
        segmentIndex: bin.segmentIndex,
        startFraction: bin.startFraction,
        endFraction: bin.endFraction,
        capacity: bin.capacity,
        occupiedSeats: bin.occupiedSeats,
        availableSeats: bin.availableSeats,
      }));
      await RideCapacitySegmentModel.insertMany(docs, { ordered: true, session });
    },

    async decrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
      const updated = await RideCapacitySegmentModel.findOneAndUpdate(
        {
          rideId: new Types.ObjectId(rideId),
          segmentIndex,
          availableSeats: { $gte: seats },
        },
        {
          $inc: {
            occupiedSeats: seats,
            availableSeats: -seats,
          },
        },
        { session, returnDocument: 'after' },
      )
        .lean<RideCapacitySegmentDocument>()
        .exec();
      return updated !== null;
    },

    async incrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
      const updated = await RideCapacitySegmentModel.findOneAndUpdate(
        {
          rideId: new Types.ObjectId(rideId),
          segmentIndex,
          occupiedSeats: { $gte: seats },
        },
        {
          $inc: {
            occupiedSeats: -seats,
            availableSeats: seats,
          },
        },
        { session, returnDocument: 'after' },
      )
        .lean<RideCapacitySegmentDocument>()
        .exec();
      return updated !== null;
    },

    async findReservationByBookingId(bookingId, session) {
      return CapacityReservationModel.findOne({ bookingId: new Types.ObjectId(bookingId) })
        .session(session ?? null)
        .lean<CapacityReservationDocument>()
        .exec();
    },

    async createReservation(input, session) {
      const [created] = await CapacityReservationModel.create(
        [
          {
            rideId: new Types.ObjectId(input.rideId),
            bookingId: new Types.ObjectId(input.bookingId),
            passengerId: new Types.ObjectId(input.passengerId),
            seats: input.seats,
            segmentIndexes: input.segmentIndexes,
            status: input.status,
          },
        ],
        { session },
      );
      if (!created) {
        throw new AppError('INTERNAL_ERROR', 'Failed to persist capacity reservation');
      }
      return created.toObject() as unknown as CapacityReservationDocument;
    },

    async transitionReservationStatus({ bookingId, fromStatuses, toStatus, releasedAt, session }) {
      const setFields: Record<string, unknown> = { status: toStatus };
      if (releasedAt) setFields['releasedAt'] = releasedAt;
      return CapacityReservationModel.findOneAndUpdate(
        {
          bookingId: new Types.ObjectId(bookingId),
          status: { $in: [...fromStatuses] },
        },
        { $set: setFields },
        { session, returnDocument: 'after' },
      )
        .lean<CapacityReservationDocument>()
        .exec();
    },
  };
}
