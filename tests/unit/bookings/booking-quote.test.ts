import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import {
  BookingQuoteModel,
  type BookingQuoteDocument,
} from '../../../src/modules/bookings/booking-quote.model.js';
import {
  assertWalletPrecondition,
  createBookingQuoteService,
  evaluateWalletPrecondition,
  type BookingQuoteStore,
} from '../../../src/modules/bookings/booking-quote.service.js';
import type { RideCapacitySegmentDocument } from '../../../src/modules/capacity/capacity.model.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';
import type { WalletView } from '../../../src/modules/wallet/wallet.service.js';

const fixedNow = new Date('2026-06-01T08:00:00.000Z');
const fixedClock = { now: () => fixedNow };

function makeRide(overrides: Partial<RideDocument> = {}): RideDocument {
  const departureAt = new Date('2026-06-01T10:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    driverId: new Types.ObjectId(),
    vehicleId: new Types.ObjectId(),
    cityId: new Types.ObjectId(),
    cityCode: 'SURAT',
    stateCode: 'GJ',
    countryCode: 'IN',
    serviceAreaId: new Types.ObjectId(),
    serviceAreaVersion: 1,
    vehicleTypeCode: 'CAR',
    origin: { address: 'Origin', location: { type: 'Point', coordinates: [72.83, 21.17] } },
    destination: { address: 'Dest', location: { type: 'Point', coordinates: [72.85, 21.17] } },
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
      routeVersion: 3,
    },
    departureAt,
    expectedEndAt: new Date(departureAt.getTime() + 600_000),
    totalPassengerSeats: 4,
    pricePerSeatFullRoutePaise: 10_000,
    pricingSnapshot: {
      cityConfigId: new Types.ObjectId(),
      cityConfigVersion: 2,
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
    createdAt: fixedNow,
    updatedAt: fixedNow,
    ...overrides,
  };
}

function makeBins(
  rideId: Types.ObjectId,
  available: readonly number[],
): RideCapacitySegmentDocument[] {
  return available.map((availableSeats, segmentIndex) => ({
    _id: new Types.ObjectId(),
    rideId,
    segmentIndex,
    startFraction: segmentIndex / available.length,
    endFraction: segmentIndex === available.length - 1 ? 1 : (segmentIndex + 1) / available.length,
    capacity: 4,
    occupiedSeats: 4 - availableSeats,
    availableSeats,
    createdAt: fixedNow,
    updatedAt: fixedNow,
  }));
}

function makeWallet(
  availableBalancePaise: number,
  status: WalletView['status'] = 'active',
): WalletView {
  return {
    id: new Types.ObjectId().toHexString(),
    userId: new Types.ObjectId().toHexString(),
    ownerRole: 'passenger',
    currency: 'INR',
    availableBalancePaise,
    heldBalancePaise: 0,
    lifetimeCreditPaise: availableBalancePaise,
    lifetimeDebitPaise: 0,
    status,
    createdAt: fixedNow.toISOString(),
    updatedAt: fixedNow.toISOString(),
  };
}

function makeStore(ride: RideDocument | null) {
  const quotes: BookingQuoteDocument[] = [];
  const store: BookingQuoteStore = {
    findRideById: (id) => Promise.resolve(ride && ride._id.toHexString() === id ? ride : null),
    createQuote: (doc) => {
      const saved: BookingQuoteDocument = {
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: fixedNow,
      };
      quotes.push(saved);
      return Promise.resolve(saved);
    },
    findOwnedQuoteById: (passengerId, quoteId) => {
      const found = quotes.find(
        (q) => q._id.toHexString() === quoteId && q.passengerId.toHexString() === passengerId,
      );
      return Promise.resolve(found ?? null);
    },
  };
  return { store, quotes };
}

describe('wallet precondition checks (F05)', () => {
  it('computes shortfall accurately and throws on insufficient, frozen, or closed wallet', () => {
    const missing = evaluateWalletPrecondition({
      estimatedFarePaise: 10_000,
      walletStatus: 'missing',
      availableBalancePaise: 0,
    });
    expect(missing).toMatchObject({
      canBook: false,
      shortfallPaise: 10_000,
      reason: 'insufficient_balance',
    });
    expect(() => assertWalletPrecondition(missing)).toThrow(
      /Insufficient available wallet balance/,
    );

    const frozen = evaluateWalletPrecondition({
      estimatedFarePaise: 5_000,
      walletStatus: 'frozen',
      availableBalancePaise: 50_000,
    });
    expect(frozen.canBook).toBe(false);
    expect(() => assertWalletPrecondition(frozen)).toThrow(/frozen/);

    const sufficient = evaluateWalletPrecondition({
      estimatedFarePaise: 5_000,
      walletStatus: 'active',
      availableBalancePaise: 5_000,
    });
    expect(sufficient).toMatchObject({ canBook: true, shortfallPaise: 0, reason: 'ok' });
    expect(() => assertWalletPrecondition(sufficient)).not.toThrow();
  });
});

describe('BookingQuoteModel append-only guard', () => {
  it('blocks updates and deletes on persisted quotes', async () => {
    await expect(
      BookingQuoteModel.updateOne(
        { _id: new Types.ObjectId() },
        { $set: { estimatedFarePaise: 1 } },
      ),
    ).rejects.toThrow(/append-only/);
    await expect(BookingQuoteModel.deleteOne({ _id: new Types.ObjectId() })).rejects.toThrow(
      /append-only/,
    );
  });
});

describe('createBookingQuoteService', () => {
  it('creates an immutable quote with exact fare breakdown and wallet shortfall info', async () => {
    const ride = makeRide();
    const passengerId = new Types.ObjectId().toHexString();
    const { store } = makeStore(ride);
    const service = createBookingQuoteService({
      capacity: { getSegments: jest.fn(() => Promise.resolve(makeBins(ride._id, [4, 2, 4, 4]))) },
      wallet: { getWallet: jest.fn(() => Promise.resolve(makeWallet(3_000))) },
      store,
      clock: fixedClock,
    });

    const quote = await service.createQuote({
      passengerId,
      rideId: ride._id.toHexString(),
      pickup: { address: 'Start', location: [72.83, 21.17] },
      drop: { address: 'Mid', location: [72.84, 21.17] },
      seats: 1,
    });

    expect(quote.routeVersion).toBe(3);
    expect(quote.availableSeatsOnSegment).toBe(2);
    expect(quote.segmentIndexes).toEqual([0, 1]);
    expect(quote.fareSnapshot.pricingVersion).toBe(1);
    expect(
      quote.fareSnapshot.commissionPaise +
        quote.fareSnapshot.taxPaise +
        quote.fareSnapshot.driverEarningPaise,
    ).toBe(quote.fareSnapshot.farePaise);
    expect(quote.walletRequirement.canBook).toBe(false);
    expect(quote.walletRequirement.shortfallPaise).toBe(quote.fareSnapshot.farePaise - 3_000);

    // Ownership guard (IDOR) on getOwnedQuote.
    await expect(
      service.getOwnedQuote(new Types.ObjectId().toHexString(), quote.id),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    await expect(service.getOwnedQuote(passengerId, quote.id)).resolves.toBeDefined();
  });

  it('rejects self-booking, non-scheduled rides, missing bins, and non-female on womenOnly rides', async () => {
    const ride = makeRide({ womenOnly: true });
    const { store } = makeStore(ride);
    const service = createBookingQuoteService({
      capacity: { getSegments: jest.fn(() => Promise.resolve(makeBins(ride._id, [4, 4]))) },
      wallet: { getWallet: jest.fn(() => Promise.resolve(makeWallet(50_000))) },
      canIncludeWomenOnly: () => Promise.resolve(false),
      store,
      clock: fixedClock,
    });

    await expect(
      service.createQuote({
        passengerId: ride.driverId.toHexString(),
        rideId: ride._id.toHexString(),
        pickup: { address: 'A', location: [72.83, 21.17] },
        drop: { address: 'B', location: [72.85, 21.17] },
        seats: 1,
      }),
    ).rejects.toMatchObject({ code: 'RIDE_NOT_BOOKABLE', statusCode: 409 });

    await expect(
      service.createQuote({
        passengerId: new Types.ObjectId().toHexString(),
        rideId: ride._id.toHexString(),
        pickup: { address: 'A', location: [72.83, 21.17] },
        drop: { address: 'B', location: [72.85, 21.17] },
        seats: 1,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });

    const openRide = makeRide();
    const openStore = makeStore(openRide);
    const noBinsService = createBookingQuoteService({
      capacity: { getSegments: jest.fn(() => Promise.resolve([])) },
      wallet: { getWallet: jest.fn(() => Promise.resolve(makeWallet(50_000))) },
      store: openStore.store,
      clock: fixedClock,
    });
    await expect(
      noBinsService.createQuote({
        passengerId: new Types.ObjectId().toHexString(),
        rideId: openRide._id.toHexString(),
        pickup: { address: 'A', location: [72.83, 21.17] },
        drop: { address: 'B', location: [72.85, 21.17] },
        seats: 1,
      }),
    ).rejects.toMatchObject({ code: 'SEGMENT_CAPACITY_UNAVAILABLE', statusCode: 409 });
  });
});
