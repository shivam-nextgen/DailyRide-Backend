import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import {
  calculateRemainingEta,
  DEFAULT_CITY_SPEED_MPS,
  estimateEtaBetweenPoints,
  MAX_ETA_SPEED_MPS,
} from '../../../src/modules/tracking/eta.js';
import {
  createTrackingPersistenceService,
  MAX_TRAIL_POINTS,
  RideTrackingPointModel,
  TRACKING_RETENTION_SECONDS,
  type RideTrackingPoint,
} from '../../../src/modules/tracking/tracking-point.model.js';

describe('tracking retention & sampled persistence (G05)', () => {
  it('enforces 30-day retention constant and append-only RideTrackingPointModel', async () => {
    expect(TRACKING_RETENTION_SECONDS).toBe(30 * 24 * 3600);
    await expect(
      RideTrackingPointModel.updateOne({ _id: new Types.ObjectId() }, { $set: { speed: 5 } }),
    ).rejects.toThrow(/append-only/);
    await expect(RideTrackingPointModel.deleteOne({ _id: new Types.ObjectId() })).rejects.toThrow(
      /append-only/,
    );
  });

  it('persists sampled points separately and caps trail queries to MAX_TRAIL_POINTS', async () => {
    const rideId = new Types.ObjectId().toHexString();
    const driverId = new Types.ObjectId().toHexString();
    const stored: RideTrackingPoint[] = [];
    const listRecentByRide = jest.fn(() => Promise.resolve([]));
    const service = createTrackingPersistenceService({
      insertPoint: (pt) => {
        stored.push(pt);
        return Promise.resolve();
      },
      listRecentByRide,
    });

    await service.recordSample(
      {
        rideId,
        lat: 21.1702,
        lng: 72.8311,
        speed: 11,
        bearing: 180,
        ts: Date.UTC(2026, 5, 1, 10, 0, 0),
        receivedAt: '2026-06-01T10:00:00.000Z',
      },
      driverId,
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.location.coordinates).toEqual([72.8311, 21.1702]);

    await service.getRecentTrail(rideId, 9_999);
    expect(listRecentByRide).toHaveBeenCalledWith(rideId, MAX_TRAIL_POINTS);
  });
});

describe('live ETA estimation (G05)', () => {
  it('handles zero distance, stopped traffic fallback, speed clamping, and point-to-point ETA', () => {
    expect(calculateRemainingEta({ distanceMeters: 0, speedMps: 10 })).toEqual({
      distanceMeters: 0,
      speedUsedMps: 0,
      etaSeconds: 0,
      etaMinutes: 0,
    });

    // Stopped at signal -> falls back to realistic city speed (not Infinity).
    const stopped = calculateRemainingEta({ distanceMeters: 1_000, speedMps: 0 });
    expect(stopped.speedUsedMps).toBe(DEFAULT_CITY_SPEED_MPS);
    expect(stopped.etaSeconds).toBeGreaterThan(0);

    // Extreme speed spike clamped to MAX_ETA_SPEED_MPS.
    const spiked = calculateRemainingEta({ distanceMeters: 600, speedMps: 90 });
    expect(spiked.speedUsedMps).toBe(MAX_ETA_SPEED_MPS);
    expect(spiked.etaSeconds).toBe(20);

    // ~2 km apart in Surat with 1.25 road factor -> reasonable minutes estimate.
    const eta = estimateEtaBetweenPoints({
      currentLocation: [72.83, 21.17],
      targetLocation: [72.85, 21.17],
      currentSpeedMps: 10,
    });
    expect(eta.distanceMeters).toBeGreaterThan(2_000);
    expect(eta.etaMinutes).toBeGreaterThanOrEqual(4);
  });
});
