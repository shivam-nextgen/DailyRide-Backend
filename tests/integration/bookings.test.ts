import mongoose, { Types } from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { AppError } from '../../src/errors/app-error.js';
import { BookingModel } from '../../src/modules/bookings/booking.model.js';
import { createBookingQuoteService } from '../../src/modules/bookings/booking-quote.service.js';
import { createBookingService } from '../../src/modules/bookings/booking.service.js';
import { createCapacityService } from '../../src/modules/capacity/capacity.service.js';
import { RideModel } from '../../src/modules/rides/ride.model.js';
import { WalletHoldModel } from '../../src/modules/wallet/wallet-hold.model.js';
import { createWalletHoldService } from '../../src/modules/wallet/wallet-hold.service.js';
import { createWalletService } from '../../src/modules/wallet/wallet.service.js';
import { useTestDatabase } from '../support/database.js';

useTestDatabase();

const newId = () => new Types.ObjectId().toHexString();

describe('booking orchestration — MongoDB replica-set transaction consistency', () => {
  beforeAll(async () => {
    await applyIndexMigrations(mongoose.connection.db!);
  }, 120_000);

  it('commits exactly one booking when competing passengers race for the final seat', async () => {
    const capacity = createCapacityService();
    const wallet = createWalletService();
    const walletHolds = createWalletHoldService({ wallet });
    const quotes = createBookingQuoteService({ capacity, wallet });
    const bookings = createBookingService({ quotes, capacity, walletHolds });

    const departureAt = new Date(Date.now() + 3_600_000);
    const ride = await RideModel.create({
      driverId: new Types.ObjectId(),
      vehicleId: new Types.ObjectId(),
      cityId: new Types.ObjectId(),
      cityCode: 'SURAT',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: new Types.ObjectId(),
      serviceAreaVersion: 1,
      vehicleTypeCode: 'CAR',
      origin: { address: 'Start', location: { type: 'Point', coordinates: [72.83, 21.17] } },
      destination: { address: 'End', location: { type: 'Point', coordinates: [72.85, 21.17] } },
      waypoints: [],
      route: {
        encodedPolyline: 'fake',
        geometry: {
          type: 'LineString',
          coordinates: [
            [72.83, 21.17],
            [72.85, 21.17],
          ],
        },
        distanceMeters: 2_000,
        durationSeconds: 600,
        routeProvider: 'fake',
        routeVersion: 1,
      },
      departureAt,
      expectedEndAt: new Date(departureAt.getTime() + 600_000),
      totalPassengerSeats: 1,
      pricePerSeatFullRoutePaise: 10_000,
      pricingSnapshot: {
        cityConfigId: new Types.ObjectId(),
        cityConfigVersion: 1,
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        minFarePaise: 2_000,
        commissionBasisPoints: 500,
      },
      bookingMode: 'instant',
      womenOnly: false,
      driverDetourLimitMeters: 500,
      rules: [],
      status: 'scheduled',
    });

    await capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const passengers = [newId(), newId(), newId(), newId()];
    const quoteIds: string[] = [];
    for (const passengerId of passengers) {
      await wallet.recordLedgerEntry({
        userId: passengerId,
        ownerRole: 'passenger',
        type: 'credit',
        source: 'razorpay_topup',
        amountPaise: 20_000,
        referenceType: 'payment',
        referenceId: newId(),
        idempotencyKey: `int:topup:${passengerId}`,
      });
      const q = await quotes.createQuote({
        passengerId,
        rideId: ride._id.toHexString(),
        pickup: { address: 'Start', location: [72.83, 21.17] },
        drop: { address: 'End', location: [72.85, 21.17] },
        seats: 1,
      });
      quoteIds.push(q.id);
    }

    const attempts = await Promise.allSettled(
      passengers.map((passengerId, i) =>
        bookings.createBooking({
          passengerId,
          quoteId: quoteIds[i]!,
          idempotencyKey: `int:book:${String(i)}`,
        }),
      ),
    );

    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    for (const rejected of attempts.filter((a) => a.status === 'rejected')) {
      expect(rejected.reason).toBeInstanceOf(AppError);
      expect((rejected.reason as AppError).code).toBe('SEGMENT_CAPACITY_UNAVAILABLE');
    }

    expect(await BookingModel.countDocuments({ rideId: ride._id })).toBe(1);
    expect(await WalletHoldModel.countDocuments({})).toBe(1);
  });
});
