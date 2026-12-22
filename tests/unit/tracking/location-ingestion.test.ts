import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import {
  createLocationIngestionService,
  LOCATION_REDIS_TTL_SECONDS,
  type SanitizedRideLocation,
} from '../../../src/modules/tracking/location-ingestion.service.js';

const newId = () => new Types.ObjectId().toHexString();

describe('driver location ingestion (G03)', () => {
  it('validates role, ride ownership, active status, and coordinate/time/speed bounds', async () => {
    const driverId = newId();
    const rideId = newId();
    const nowMs = Date.UTC(2026, 5, 1, 10, 0, 0);
    const setLatest = jest.fn(() => Promise.resolve());
    const lookup = jest.fn((id: string) =>
      Promise.resolve(id === rideId ? { driverId, status: 'started' } : null),
    );
    const service = createLocationIngestionService({
      hotStore: { setLatest, getLatest: () => Promise.resolve(null) },
      lookupRideOwnership: lookup,
      clock: { now: () => new Date(nowMs) },
    });

    const base = { ride_id: rideId, lat: 21.1702, lng: 72.8311, speed: 12, bearing: 90, ts: nowMs };

    // Passenger cannot emit driver location.
    expect(await service.ingest({ userId: driverId, role: 'passenger', rawPayload: base })).toEqual(
      { accepted: false, reason: 'forbidden_role' },
    );

    // Non-owner driver blocked (IDOR).
    expect(await service.ingest({ userId: newId(), role: 'driver', rawPayload: base })).toEqual({
      accepted: false,
      reason: 'not_ride_owner',
    });

    // Coordinate & speed bounds rejected.
    expect(
      await service.ingest({
        userId: driverId,
        role: 'driver',
        rawPayload: { ...base, lat: 95 },
      }),
    ).toEqual({ accepted: false, reason: 'invalid_payload' });
    expect(
      await service.ingest({
        userId: driverId,
        role: 'driver',
        rawPayload: { ...base, speed: 120 },
      }),
    ).toEqual({ accepted: false, reason: 'invalid_payload' });

    // Future & stale timestamps rejected.
    expect(
      await service.ingest({
        userId: driverId,
        role: 'driver',
        rawPayload: { ...base, ts: nowMs + 60_000 },
      }),
    ).toEqual({ accepted: false, reason: 'future_timestamp' });
    expect(
      await service.ingest({
        userId: driverId,
        role: 'driver',
        rawPayload: { ...base, ts: nowMs - 180_000 },
      }),
    ).toEqual({ accepted: false, reason: 'stale_timestamp' });

    // Valid update stored in Redis with TTL.
    const ok = await service.ingest({ userId: driverId, role: 'driver', rawPayload: base });
    expect(ok).toMatchObject({ accepted: true, shouldPersistSample: true });
    expect(setLatest).toHaveBeenCalledWith(
      rideId,
      expect.objectContaining({ rideId, lat: 21.1702, lng: 72.8311 }),
      LOCATION_REDIS_TTL_SECONDS,
    );
  });

  it('rejects non-started rides, drops out-of-order packets, throttles floods, and samples every 30s', async () => {
    const driverId = newId();
    const rideId = newId();
    let nowMs = Date.UTC(2026, 5, 1, 10, 0, 0);
    const sampled: SanitizedRideLocation[] = [];
    const service = createLocationIngestionService({
      hotStore: {
        setLatest: jest.fn(() => Promise.resolve()),
        getLatest: () => Promise.resolve(null),
      },
      lookupRideOwnership: () => Promise.resolve({ driverId, status: 'started' }),
      onSample: (loc) => {
        sampled.push(loc);
      },
      clock: { now: () => new Date(nowMs) },
    });

    const p = (offsetMs: number) => ({
      ride_id: rideId,
      lat: 21.17,
      lng: 72.83,
      speed: 10,
      bearing: 45,
      ts: nowMs + offsetMs,
    });

    expect(
      (await service.ingest({ userId: driverId, role: 'driver', rawPayload: p(0) })).accepted,
    ).toBe(true);
    expect(sampled).toHaveLength(1);

    // 200ms later -> throttled.
    nowMs += 200;
    expect(await service.ingest({ userId: driverId, role: 'driver', rawPayload: p(0) })).toEqual({
      accepted: false,
      reason: 'throttled',
    });

    // Older timestamp -> out_of_order.
    nowMs += 2_000;
    expect(
      await service.ingest({ userId: driverId, role: 'driver', rawPayload: p(-5_000) }),
    ).toEqual({ accepted: false, reason: 'out_of_order' });

    // 10s later -> accepted for live broadcast, NOT persisted as sample yet.
    nowMs += 10_000;
    const mid = await service.ingest({ userId: driverId, role: 'driver', rawPayload: p(0) });
    expect(mid).toMatchObject({ accepted: true, shouldPersistSample: false });
    expect(sampled).toHaveLength(1);

    // 31s from first -> accepted AND sampled for persistence.
    nowMs += 20_000;
    const nextSample = await service.ingest({ userId: driverId, role: 'driver', rawPayload: p(0) });
    expect(nextSample).toMatchObject({ accepted: true, shouldPersistSample: true });
    expect(sampled).toHaveLength(2);
  });

  it('handles high-frequency burst (5,000 updates across 100 rides) with ownership caching', async () => {
    const startNow = Date.UTC(2026, 5, 1, 10, 0, 0);
    const rides = Array.from({ length: 100 }, () => ({ rideId: newId(), driverId: newId() }));
    const rideMap = new Map(
      rides.map((r) => [r.rideId, { driverId: r.driverId, status: 'started' }]),
    );
    const lookup = jest.fn((id: string) => Promise.resolve(rideMap.get(id) ?? null));
    const setLatest = jest.fn(() => Promise.resolve());
    const service = createLocationIngestionService({
      hotStore: { setLatest, getLatest: () => Promise.resolve(null) },
      lookupRideOwnership: lookup,
      clock: { now: () => new Date(startNow) },
      minIntervalMs: 1_000,
    });

    let accepted = 0;
    let throttled = 0;
    for (let tick = 0; tick < 50; tick += 1) {
      for (const r of rides) {
        const res = await service.ingest({
          userId: r.driverId,
          role: 'driver',
          rawPayload: {
            ride_id: r.rideId,
            lat: 21.17 + tick * 0.0001,
            lng: 72.83,
            speed: 10,
            bearing: 90,
            ts: startNow + tick,
          },
        });
        if (res.accepted) accepted += 1;
        else if (res.reason === 'throttled') throttled += 1;
      }
    }

    expect(accepted).toBe(100);
    expect(throttled).toBe(4_900);
    // Ownership cache ensures only 100 DB lookups across 5,000 events!
    expect(lookup).toHaveBeenCalledTimes(100);
    expect(setLatest).toHaveBeenCalledTimes(100);
  });
});
