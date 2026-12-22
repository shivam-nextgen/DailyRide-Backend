import mongoose, { Types } from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { AppError } from '../../src/errors/app-error.js';
import {
  CapacityReservationModel,
  RideCapacitySegmentModel,
} from '../../src/modules/capacity/capacity.model.js';
import { createCapacityService } from '../../src/modules/capacity/capacity.service.js';
import { useTestDatabase } from '../support/database.js';

useTestDatabase();

const newId = () => new Types.ObjectId().toHexString();

describe('capacity service — MongoDB replica-set concurrency', () => {
  beforeAll(async () => {
    await applyIndexMigrations(mongoose.connection.db!);
  }, 120_000);

  it('prevents oversell when competing bookings race for the final seat', async () => {
    const service = createCapacityService();
    const rideId = newId();

    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        service.reserveSegments({
          rideId,
          bookingId: newId(),
          passengerId: newId(),
          seats: 1,
          pickupFraction: 0.25,
          dropFraction: 0.75,
        }),
      ),
    );

    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(AppError);
      expect((r.reason as AppError).code).toBe('SEGMENT_CAPACITY_UNAVAILABLE');
    }

    const reservations = await CapacityReservationModel.find({
      rideId: new Types.ObjectId(rideId),
    }).lean();
    expect(reservations).toHaveLength(1);

    const segments = await RideCapacitySegmentModel.find({
      rideId: new Types.ObjectId(rideId),
    })
      .sort({ segmentIndex: 1 })
      .lean();
    expect(segments.map((s) => s.availableSeats)).toEqual([1, 0, 0, 1]);
    expect(segments.map((s) => s.occupiedSeats)).toEqual([0, 1, 1, 0]);
  });

  it('allows concurrent non-overlapping legs to book the same single seat', async () => {
    const service = createCapacityService();
    const rideId = newId();

    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const [legA, legB] = await Promise.all([
      service.reserveSegments({
        rideId,
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0,
        dropFraction: 0.5,
      }),
      service.reserveSegments({
        rideId,
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0.5,
        dropFraction: 1,
      }),
    ]);

    expect(legA.segmentIndexes).toEqual([0, 1]);
    expect(legB.segmentIndexes).toEqual([2, 3]);

    const segments = await RideCapacitySegmentModel.find({
      rideId: new Types.ObjectId(rideId),
    })
      .sort({ segmentIndex: 1 })
      .lean();
    expect(segments.every((s) => s.occupiedSeats === 1 && s.availableSeats === 0)).toBe(true);
  });

  it('rolls back earlier bin decrements when the final bin has insufficient seats', async () => {
    const service = createCapacityService();
    const rideId = newId();

    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    await service.reserveSegments({
      rideId,
      bookingId: newId(),
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0.75,
      dropFraction: 1,
    });

    await expect(
      service.reserveSegments({
        rideId,
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0,
        dropFraction: 1,
      }),
    ).rejects.toMatchObject({ code: 'SEGMENT_CAPACITY_UNAVAILABLE', statusCode: 409 });

    const segments = await RideCapacitySegmentModel.find({
      rideId: new Types.ObjectId(rideId),
    })
      .sort({ segmentIndex: 1 })
      .lean();
    expect(segments.map((s) => s.occupiedSeats)).toEqual([0, 0, 0, 1]);
    expect(segments.map((s) => s.availableSeats)).toEqual([1, 1, 1, 0]);
  });

  it('releases seats exactly once under concurrent duplicate release calls', async () => {
    const service = createCapacityService();
    const rideId = newId();
    const bookingId = newId();

    await service.initializeRideSegments({
      rideId,
      distanceMeters: 1_500,
      capacity: 2,
      binSizeMeters: 500,
    });

    await service.reserveSegments({
      rideId,
      bookingId,
      passengerId: newId(),
      seats: 2,
      pickupFraction: 0,
      dropFraction: 1,
    });

    const results = await Promise.all([
      service.releaseReservation({ bookingId }),
      service.releaseReservation({ bookingId }),
      service.releaseReservation({ bookingId }),
    ]);

    const releasedCount = results.filter((r) => r.released).length;
    expect(releasedCount).toBe(1);

    const segments = await RideCapacitySegmentModel.find({
      rideId: new Types.ObjectId(rideId),
    })
      .sort({ segmentIndex: 1 })
      .lean();
    expect(segments.every((s) => s.occupiedSeats === 0 && s.availableSeats === 2)).toBe(true);
  });
});
