import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import type { RideCapacitySegmentDocument } from '../../../src/modules/capacity/capacity.model.js';
import type { CandidateSearchService } from '../../../src/modules/rides/candidate-search.service.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';
import { searchRidesBodySchema } from '../../../src/modules/rides/ride.validation.js';
import {
  createRideSearchService,
  projectSegmentAvailability,
} from '../../../src/modules/rides/search-availability.service.js';

const fixedClock = { now: () => new Date('2026-06-01T08:00:00.000Z') };

/** Builds a straight ~2 km east-west ride in Surat starting near (72.83, 21.17). */
function makeRide(overrides: Partial<RideDocument> = {}): RideDocument {
  const startLng = 72.83;
  const endLng = 72.85; // ~2.07 km at 21.17°N
  const lat = 21.17;
  const departureAt = new Date('2026-06-01T09:00:00.000Z');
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
    origin: { address: 'Origin', location: { type: 'Point', coordinates: [startLng, lat] } },
    destination: { address: 'Dest', location: { type: 'Point', coordinates: [endLng, lat] } },
    waypoints: [],
    route: {
      encodedPolyline: 'fake',
      geometry: {
        type: 'LineString',
        coordinates: [
          [startLng, lat],
          [endLng, lat],
        ],
      },
      distanceMeters: 2_000,
      durationSeconds: 600,
      routeProvider: 'fake',
      routeVersion: 1,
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
      commissionBasisPoints: 1_000,
    },
    bookingMode: 'instant',
    womenOnly: false,
    driverDetourLimitMeters: 500,
    rules: [],
    status: 'scheduled',
    createdAt: fixedClock.now(),
    updatedAt: fixedClock.now(),
    ...overrides,
  };
}

function makeBins(
  rideId: Types.ObjectId,
  availablePerBin: readonly number[],
  capacity = 4,
): RideCapacitySegmentDocument[] {
  const count = availablePerBin.length;
  return availablePerBin.map((availableSeats, segmentIndex) => ({
    _id: new Types.ObjectId(),
    rideId,
    segmentIndex,
    startFraction: segmentIndex / count,
    endFraction: segmentIndex === count - 1 ? 1 : (segmentIndex + 1) / count,
    capacity,
    occupiedSeats: capacity - availableSeats,
    availableSeats,
    createdAt: fixedClock.now(),
    updatedAt: fixedClock.now(),
  }));
}

describe('projectSegmentAvailability (pure regression checks)', () => {
  it('never falls back to global seats when bins are missing or non-contiguous', () => {
    expect(projectSegmentAvailability(undefined, 0, 1, 1)).toBeNull();
    expect(projectSegmentAvailability([], 0, 1, 1)).toBeNull();

    const gapped = [
      { segmentIndex: 0, capacity: 4, occupiedSeats: 0, availableSeats: 4 },
      { segmentIndex: 2, capacity: 4, occupiedSeats: 0, availableSeats: 4 },
    ];
    expect(projectSegmentAvailability(gapped, 0, 1, 1)).toBeNull();
  });

  it('computes bottleneck availability strictly from overlapping bins', () => {
    const bins = [
      { segmentIndex: 0, capacity: 4, occupiedSeats: 0, availableSeats: 4 },
      { segmentIndex: 1, capacity: 4, occupiedSeats: 2, availableSeats: 2 },
      { segmentIndex: 2, capacity: 4, occupiedSeats: 3, availableSeats: 1 },
      { segmentIndex: 3, capacity: 4, occupiedSeats: 0, availableSeats: 4 },
    ];

    expect(projectSegmentAvailability(bins, 0.25, 0.75, 1)).toEqual({
      availableSeats: 1,
      segmentIndexes: [1, 2],
      binCount: 4,
    });
    expect(projectSegmentAvailability(bins, 0.25, 0.75, 2)).toBeNull();
    expect(projectSegmentAvailability(bins, 0.75, 1, 4)).toEqual({
      availableSeats: 4,
      segmentIndexes: [3],
      binCount: 4,
    });
  });
});

describe('createRideSearchService', () => {
  it('projects availability from segment reservations, excludes rides without bins, and batches lookups', async () => {
    const cityId = new Types.ObjectId().toHexString();
    const soldOutMidRide = makeRide({ totalPassengerSeats: 4 }); // bin 1 full
    const partialRide = makeRide({ totalPassengerSeats: 4 }); // min available 2 on [0, 0.5]
    const uninitializedRide = makeRide({ totalPassengerSeats: 4 }); // NO bins -> must be excluded!
    const adjacentFreeRide = makeRide({ totalPassengerSeats: 1 }); // Bike: [0.5, 1] full, [0, 0.5] free

    const findCandidates = jest.fn<CandidateSearchService['findCandidates']>(() =>
      Promise.resolve({
        cityId,
        items: [soldOutMidRide, partialRide, uninitializedRide, adjacentFreeRide],
        page: 1,
        limit: 100,
        hasMore: false,
      }),
    );
    const getSegmentsByRideIds = jest.fn((_rideIds: readonly string[]) => {
      const map = new Map<string, RideCapacitySegmentDocument[]>();
      map.set(soldOutMidRide._id.toHexString(), makeBins(soldOutMidRide._id, [4, 0, 4, 4], 4));
      map.set(partialRide._id.toHexString(), makeBins(partialRide._id, [3, 2, 4, 4], 4));
      map.set(adjacentFreeRide._id.toHexString(), makeBins(adjacentFreeRide._id, [1, 1, 0, 0], 1));
      return Promise.resolve(map);
    });

    const service = createRideSearchService({
      candidates: {
        findCandidates,
        explainCandidates: jest.fn<CandidateSearchService['explainCandidates']>(),
      },
      capacity: { getSegmentsByRideIds },
      clock: fixedClock,
    });

    const response = await service.search({
      passengerId: new Types.ObjectId().toHexString(),
      pickup: [72.83, 21.17],
      drop: [72.84, 21.17], // [0, 0.5] -> bins 0, 1
      departureAt: new Date('2026-06-01T09:00:00.000Z'),
      seats: 1,
    });

    // Single batched query (zero N+1)
    expect(getSegmentsByRideIds).toHaveBeenCalledTimes(1);
    expect(getSegmentsByRideIds.mock.calls[0]?.[0]).toHaveLength(4);
    expect(response.authoritative).toBe(false);
    expect(response.cityId).toBe(cityId);

    // soldOutMidRide (bin 1 = 0) and uninitializedRide (no bins) MUST be excluded
    expect(response.items.map((item) => item.rideId)).toEqual([
      partialRide._id.toHexString(),
      adjacentFreeRide._id.toHexString(),
    ]);

    expect(response.items[0]?.availability).toEqual({
      availableSeats: 2,
      segmentIndexes: [0, 1],
      binCount: 4,
    });
    expect(response.items[0]?.fareQuote.farePaise).toBeGreaterThanOrEqual(2_000);
    expect(response.items[0]?.fareQuote.pricingVersion).toBe(1);
    expect(response.items[0]?.fareQuote.cityConfigVersion).toBe(2);

    // Bike ride sold on [0.5, 1.0] still offers its seat on [0.0, 0.5]
    expect(response.items[1]?.availability).toEqual({
      availableSeats: 1,
      segmentIndexes: [0, 1],
      binCount: 4,
    });
  });

  it('paginates cleanly after filtering out full rides and gates womenOnly server-side', async () => {
    const cityId = new Types.ObjectId().toHexString();
    const fullRide = makeRide();
    const openRide1 = makeRide({
      departureAt: new Date('2026-06-01T09:00:00.000Z'),
    });
    const openRide2 = makeRide({
      departureAt: new Date('2026-06-01T09:15:00.000Z'),
    });

    const findCandidates = jest.fn<CandidateSearchService['findCandidates']>(() =>
      Promise.resolve({
        cityId,
        items: [fullRide, openRide1, openRide2],
        page: 1,
        limit: 100,
        hasMore: false,
      }),
    );
    const getSegmentsByRideIds = jest.fn((_rideIds: readonly string[]) => {
      const map = new Map<string, RideCapacitySegmentDocument[]>();
      map.set(fullRide._id.toHexString(), makeBins(fullRide._id, [0, 0], 4));
      map.set(openRide1._id.toHexString(), makeBins(openRide1._id, [2, 2], 4));
      map.set(openRide2._id.toHexString(), makeBins(openRide2._id, [3, 3], 4));
      return Promise.resolve(map);
    });
    const canIncludeWomenOnly = jest.fn(() => Promise.resolve(true));

    const service = createRideSearchService({
      candidates: {
        findCandidates,
        explainCandidates: jest.fn<CandidateSearchService['explainCandidates']>(),
      },
      capacity: { getSegmentsByRideIds },
      canIncludeWomenOnly,
      clock: fixedClock,
    });

    const page1 = await service.search({
      passengerId: new Types.ObjectId().toHexString(),
      pickup: [72.83, 21.17],
      drop: [72.85, 21.17],
      departureAt: new Date('2026-06-01T09:00:00.000Z'),
      seats: 1,
      page: 1,
      limit: 1,
    });

    expect(findCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ includeWomenOnly: true }),
    );
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.rideId).toBe(openRide1._id.toHexString());
    expect(page1.hasMore).toBe(true);
  });

  it('defaults includeWomenOnly to false when no profile resolver is provided', async () => {
    const findCandidates = jest.fn<CandidateSearchService['findCandidates']>(() =>
      Promise.resolve({
        cityId: new Types.ObjectId().toHexString(),
        items: [],
        page: 1,
        limit: 100,
        hasMore: false,
      }),
    );
    const service = createRideSearchService({
      candidates: {
        findCandidates,
        explainCandidates: jest.fn<CandidateSearchService['explainCandidates']>(),
      },
      capacity: { getSegmentsByRideIds: jest.fn(() => Promise.resolve(new Map())) },
      clock: fixedClock,
    });

    await service.search({
      passengerId: new Types.ObjectId().toHexString(),
      pickup: [72.83, 21.17],
      drop: [72.85, 21.17],
      departureAt: new Date('2026-06-01T09:00:00.000Z'),
      seats: 1,
    });

    expect(findCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ includeWomenOnly: false }),
    );
  });
});

describe('searchRidesBodySchema', () => {
  it('validates valid search body and rejects identical pickup and drop', () => {
    const valid = searchRidesBodySchema.safeParse({
      pickup: [72.83, 21.17],
      drop: [72.85, 21.17],
      departure_at: '2026-06-01T09:00:00+05:30',
      seats: 2,
    });
    expect(valid.success).toBe(true);

    const same = searchRidesBodySchema.safeParse({
      pickup: [72.83, 21.17],
      drop: [72.83, 21.17],
      departure_at: '2026-06-01T09:00:00+05:30',
    });
    expect(same.success).toBe(false);
  });
});
