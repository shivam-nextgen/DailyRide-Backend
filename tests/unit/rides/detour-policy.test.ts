import { jest } from '@jest/globals';
import {
  checkPassengerDetour,
  evaluateRoadDetour,
  evaluateStraightLineDetour,
  validateDriverDetourLimit,
} from '../../../src/modules/rides/detour-policy.js';
import type { MapsProvider } from '../../../src/services/maps/maps-provider.js';
import { buildRouteIndex, type LngLat } from '../../../src/utils/route-geometry.js';

const route: LngLat[] = [
  [72.84, 21.2],
  [72.79, 21.2],
  [72.74, 21.2],
];
const routeIndex = buildRouteIndex(route);

describe('validateDriverDetourLimit', () => {
  it('accepts 0 up to the city maximum', () => {
    expect(() => validateDriverDetourLimit(0, 0)).not.toThrow();
    expect(() => validateDriverDetourLimit(0, 5_000)).not.toThrow();
    expect(() => validateDriverDetourLimit(5_000, 5_000)).not.toThrow();
  });

  it('rejects negative, fractional, or above-city-max limits', () => {
    expect(() => validateDriverDetourLimit(-1, 5_000)).toThrow(/non-negative/);
    expect(() => validateDriverDetourLimit(100.5, 5_000)).toThrow(/non-negative/);
    expect(() => validateDriverDetourLimit(5_001, 5_000)).toThrow(/cannot exceed/);
    expect(() => validateDriverDetourLimit(100, 0)).toThrow(/cannot exceed/);
  });
});

describe('evaluateStraightLineDetour', () => {
  it('accepts on-route forward pickup/drop without requiring a road check', () => {
    const result = evaluateStraightLineDetour({
      pickup: [72.82, 21.2],
      drop: [72.76, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 0,
    });
    expect(result.allowed).toBe(true);
    expect(result.requiresRoadCheck).toBe(false);
    expect(result.pickupOffsetMeters).toBeLessThan(1);
    expect(result.dropOffsetMeters).toBeLessThan(1);
  });

  it('rejects wrong-direction pickup and drop', () => {
    const result = evaluateStraightLineDetour({
      pickup: [72.76, 21.2],
      drop: [72.82, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 5_000,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('WRONG_DIRECTION');
  });

  it('rejects when combined straight-line offset exceeds detour limit + snap tolerance', () => {
    // Each point shifted ~0.003 deg north (~333 m) -> combined ~666 m > 500 + 50.
    const result = evaluateStraightLineDetour({
      pickup: [72.82, 21.203],
      drop: [72.76, 21.203],
      route: routeIndex,
      driverDetourLimitMeters: 500,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('DETOUR_LIMIT_EXCEEDED');
  });

  it('flags off-route points within limit as requiring an authoritative road check', () => {
    // ~222 m north of route, limit 1500 m.
    const result = evaluateStraightLineDetour({
      pickup: [72.82, 21.202],
      drop: [72.76, 21.2],
      route: routeIndex,
      driverDetourLimitMeters: 1_500,
    });
    expect(result.allowed).toBe(true);
    expect(result.requiresRoadCheck).toBe(true);
  });
});

describe('evaluateRoadDetour & checkPassengerDetour', () => {
  const makeMaps = (distanceMeters: number, durationSeconds: number) => {
    const computeRoute = jest.fn<MapsProvider['computeRoute']>().mockResolvedValue({
      encodedPolyline: 'abc',
      distanceMeters,
      durationSeconds,
      provider: 'google',
    });
    return { computeRoute };
  };

  it('allows road detour within limit and rejects when road detour exceeds limit (even if straight-line passed)', async () => {
    const within = makeMaps(11_200, 1_350);
    const ok = await evaluateRoadDetour({
      origin: route[0]!,
      destination: route[2]!,
      pickup: [72.82, 21.202],
      drop: [72.76, 21.2],
      canonicalDistanceMeters: 10_000,
      canonicalDurationSeconds: 1_200,
      driverDetourLimitMeters: 1_500,
      maps: within,
    });
    expect(ok).toEqual({
      allowed: true,
      extraDistanceMeters: 1_200,
      extraDurationSeconds: 150,
      detouredDistanceMeters: 11_200,
      detouredDurationSeconds: 1_350,
      limitMeters: 1_500,
      roadCheckPerformed: true,
    });

    // Straight-line offset is ~222 m, but actual road detour (river/U-turn) is 2,400 m > 1,500 m.
    const over = makeMaps(12_400, 1_600);
    const rejected = await checkPassengerDetour({
      origin: route[0]!,
      destination: route[2]!,
      pickup: [72.82, 21.202],
      drop: [72.76, 21.2],
      route: routeIndex,
      canonicalDistanceMeters: 10_000,
      canonicalDurationSeconds: 1_200,
      driverDetourLimitMeters: 1_500,
      maps: over,
    });
    expect(rejected.allowed).toBe(false);
    expect(rejected.reason).toBe('DETOUR_LIMIT_EXCEEDED');
    expect(rejected.road?.extraDistanceMeters).toBe(2_400);
    expect(over.computeRoute).toHaveBeenCalledTimes(1);
  });

  it('skips paid road routing call when pickup/drop sit on the route or fail pre-filter', async () => {
    const maps = makeMaps(10_000, 1_200);

    const onRoute = await checkPassengerDetour({
      origin: route[0]!,
      destination: route[2]!,
      pickup: [72.82, 21.2],
      drop: [72.76, 21.2],
      route: routeIndex,
      canonicalDistanceMeters: 10_000,
      canonicalDurationSeconds: 1_200,
      driverDetourLimitMeters: 1_500,
      maps,
    });
    expect(onRoute.allowed).toBe(true);
    expect(onRoute.road?.roadCheckPerformed).toBe(false);
    expect(maps.computeRoute).not.toHaveBeenCalled();

    const wrongDir = await checkPassengerDetour({
      origin: route[0]!,
      destination: route[2]!,
      pickup: [72.76, 21.2],
      drop: [72.82, 21.2],
      route: routeIndex,
      canonicalDistanceMeters: 10_000,
      canonicalDurationSeconds: 1_200,
      driverDetourLimitMeters: 1_500,
      maps,
    });
    expect(wrongDir.allowed).toBe(false);
    expect(wrongDir.reason).toBe('WRONG_DIRECTION');
    expect(maps.computeRoute).not.toHaveBeenCalled();
  });
});
