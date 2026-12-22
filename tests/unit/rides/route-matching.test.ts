import { Types } from 'mongoose';
import {
  matchCandidateRides,
  matchPickupDropToRoute,
} from '../../../src/modules/rides/route-matching.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';
import { buildRouteIndex, type LngLat } from '../../../src/utils/route-geometry.js';

const route: LngLat[] = [
  [72.84, 21.2],
  [72.79, 21.2],
  [72.74, 21.2],
];
const routeIndex = buildRouteIndex(route);

function candidate(overrides: Partial<RideDocument> & { offsetLat?: number } = {}): RideDocument {
  const lat = 21.2 + (overrides.offsetLat ?? 0);
  return {
    _id: new Types.ObjectId(),
    driverId: new Types.ObjectId(),
    vehicleId: new Types.ObjectId(),
    cityId: new Types.ObjectId(),
    cityCode: 'SUR',
    stateCode: 'GJ',
    countryCode: 'IN',
    serviceAreaId: new Types.ObjectId(),
    serviceAreaVersion: 1,
    vehicleTypeCode: 'CAR',
    origin: { address: 'Start', location: { type: 'Point', coordinates: [72.84, lat] } },
    destination: { address: 'End', location: { type: 'Point', coordinates: [72.74, lat] } },
    waypoints: [],
    route: {
      encodedPolyline: 'abc',
      geometry: {
        type: 'LineString',
        coordinates: [
          [72.84, lat],
          [72.79, lat],
          [72.74, lat],
        ],
      },
      distanceMeters: 12_000,
      durationSeconds: 1_200,
      routeProvider: 'google',
      routeVersion: 1,
    },
    departureAt: new Date('2030-06-01T11:00:00Z'),
    expectedEndAt: new Date('2030-06-01T11:20:00Z'),
    totalPassengerSeats: 4,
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
    driverDetourLimitMeters: 2_000,
    rules: [],
    status: 'scheduled',
    createdAt: new Date('2030-06-01T09:00:00Z'),
    updatedAt: new Date('2030-06-01T09:00:00Z'),
    ...overrides,
  };
}

describe('matchPickupDropToRoute', () => {
  it('matches full route and partial forward segment using canonical distance', () => {
    const full = matchPickupDropToRoute({
      pickup: route[0]!,
      drop: route[2]!,
      route: routeIndex,
      canonicalDistanceMeters: 12_000,
      driverDetourLimitMeters: 0,
    });
    expect(full.matched).toBe(true);
    if (full.matched) {
      expect(full.segmentFraction).toBeCloseTo(1, 6);
      expect(full.segmentDistanceMeters).toBe(12_000);
      expect(full.requiresRoadDetourCheck).toBe(false);
    }

    const half = matchPickupDropToRoute({
      pickup: [72.815, 21.2],
      drop: [72.765, 21.2],
      route: routeIndex,
      canonicalDistanceMeters: 12_000,
      driverDetourLimitMeters: 0,
    });
    expect(half.matched).toBe(true);
    if (half.matched) {
      expect(half.pickup.routeFraction).toBeCloseTo(0.25, 2);
      expect(half.drop.routeFraction).toBeCloseTo(0.75, 2);
      expect(half.segmentFraction).toBeCloseTo(0.5, 2);
      expect(half.segmentDistanceMeters).toBeGreaterThan(5_900);
      expect(half.segmentDistanceMeters).toBeLessThan(6_100);
    }
  });

  it('rejects off-route pickup and off-route drop beyond snapping tolerance', () => {
    // 0.015 deg north ≈ 1,668 m > 1,000 m default snapping tolerance.
    const badPickup = matchPickupDropToRoute({
      pickup: [72.82, 21.215],
      drop: [72.76, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 5_000,
    });
    expect(badPickup.matched).toBe(false);
    if (!badPickup.matched) expect(badPickup.reason).toBe('PICKUP_OFF_ROUTE');

    const badDrop = matchPickupDropToRoute({
      pickup: [72.82, 21.2],
      drop: [72.76, 21.215],
      route: routeIndex,
      driverDetourLimitMeters: 5_000,
    });
    expect(badDrop.matched).toBe(false);
    if (!badDrop.matched) expect(badDrop.reason).toBe('DROP_OFF_ROUTE');
  });

  it('rejects wrong direction and segments shorter than minimum distance', () => {
    const wrong = matchPickupDropToRoute({
      pickup: [72.76, 21.2],
      drop: [72.82, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 2_000,
    });
    expect(wrong.matched).toBe(false);
    if (!wrong.matched) expect(wrong.reason).toBe('WRONG_DIRECTION');

    const tiny = matchPickupDropToRoute({
      pickup: [72.82, 21.2],
      drop: [72.8195, 21.2], // ~52 m < 100 m
      route: routeIndex,
      driverDetourLimitMeters: 2_000,
    });
    expect(tiny.matched).toBe(false);
    if (!tiny.matched) expect(tiny.reason).toBe('SEGMENT_TOO_SHORT');
  });

  it('rejects points inside snapping tolerance that exceed ride detour limit', () => {
    // 0.005 deg north ≈ 556 m (<= 1,000 m snap), but ride allows only 300 m (+ 50 m GPS tol).
    const overDetour = matchPickupDropToRoute({
      pickup: [72.82, 21.205],
      drop: [72.76, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 300,
    });
    expect(overDetour.matched).toBe(false);
    if (!overDetour.matched) expect(overDetour.reason).toBe('DETOUR_LIMIT_EXCEEDED');
  });
});

describe('matchCandidateRides', () => {
  it('filters unmatched rides and ranks closer matches first, breaking ties by departureAt', () => {
    const far = candidate({ offsetLat: 0.003, departureAt: new Date('2030-06-01T10:30:00Z') });
    const closeLater = candidate({
      offsetLat: 0,
      departureAt: new Date('2030-06-01T11:30:00Z'),
    });
    const closeEarlier = candidate({
      offsetLat: 0,
      departureAt: new Date('2030-06-01T11:00:00Z'),
    });
    const offRoute = candidate({ offsetLat: 0.05 });

    const ranked = matchCandidateRides([far, offRoute, closeLater, closeEarlier], {
      pickup: [72.82, 21.2],
      drop: [72.76, 21.2],
    });
    expect(ranked.map((r) => r.ride._id)).toEqual([closeEarlier._id, closeLater._id, far._id]);
  });
});
