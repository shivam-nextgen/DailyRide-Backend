import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import {
  createTrackingAuthService,
  type TrackingAuthStore,
} from '../../../src/modules/tracking/tracking-auth.service.js';
import {
  registerTrackingRoomHandlers,
  type RoomAck,
} from '../../../src/realtime/tracking-room-handler.js';

const newId = () => new Types.ObjectId().toHexString();

describe('passenger & driver tracking authorization (G04)', () => {
  it('allows only owning driver or passengers with confirmed/picked_up bookings to join ride rooms', async () => {
    const rideId = newId();
    const driverId = newId();
    const passengerId = newId();
    const strangerId = newId();
    const store: TrackingAuthStore = {
      findRideDriverAndStatus: (id) =>
        Promise.resolve(id === rideId ? { driverId, status: 'started' } : null),
      hasTrackablePassengerBooking: (rId, pId) =>
        Promise.resolve(rId === rideId && pId === passengerId),
      findOwnedBooking: () => Promise.resolve(null),
    };
    const service = createTrackingAuthService({
      hotStore: { getLatest: () => Promise.resolve(null) },
      store,
    });

    // Owning driver allowed; other driver denied with uniform reason.
    expect(
      await service.authorizeRideRoomJoin({ userId: driverId, role: 'driver', rideId }),
    ).toEqual({
      allowed: true,
      rideId,
    });
    expect(
      await service.authorizeRideRoomJoin({ userId: strangerId, role: 'driver', rideId }),
    ).toEqual({
      allowed: false,
      reason: 'not_authorized',
    });

    // Booked passenger allowed; stranger denied; invalid rideId rejected.
    expect(
      await service.authorizeRideRoomJoin({ userId: passengerId, role: 'passenger', rideId }),
    ).toEqual({ allowed: true, rideId });
    expect(
      await service.authorizeRideRoomJoin({ userId: strangerId, role: 'passenger', rideId }),
    ).toEqual({ allowed: false, reason: 'not_authorized' });
    expect(
      await service.authorizeRideRoomJoin({
        userId: passengerId,
        role: 'passenger',
        rideId: 'bad',
      }),
    ).toEqual({ allowed: false, reason: 'invalid_ride_id' });
  });

  it('returns latest location with age for active booking and blocks IDOR or completed bookings', async () => {
    const rideId = new Types.ObjectId();
    const bookingId = new Types.ObjectId();
    const passengerId = new Types.ObjectId();
    const nowMs = Date.UTC(2026, 5, 1, 10, 0, 10);

    const store: TrackingAuthStore = {
      findRideDriverAndStatus: () => Promise.resolve(null),
      hasTrackablePassengerBooking: () => Promise.resolve(false),
      findOwnedBooking: (pId, bId) => {
        if (bId !== bookingId.toHexString() || pId !== passengerId.toHexString()) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          _id: bookingId,
          rideId,
          passengerId,
          status: 'picked_up',
        });
      },
    };
    const service = createTrackingAuthService({
      hotStore: {
        getLatest: () =>
          Promise.resolve({
            rideId: rideId.toHexString(),
            lat: 21.1702,
            lng: 72.8311,
            speed: 12,
            bearing: 90,
            ts: nowMs - 3_000,
            receivedAt: new Date(nowMs - 2_500).toISOString(),
          }),
      },
      store,
      clock: { now: () => new Date(nowMs) },
    });

    // IDOR: another passenger gets 404.
    await expect(
      service.getBookingTracking({ passengerId: newId(), bookingId: bookingId.toHexString() }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const view = await service.getBookingTracking({
      passengerId: passengerId.toHexString(),
      bookingId: bookingId.toHexString(),
    });
    expect(view.location?.ageMs).toBe(3_000);
    expect(view.location?.lat).toBe(21.1702);

    // Completed booking cannot view live location.
    const completedService = createTrackingAuthService({
      hotStore: { getLatest: () => Promise.resolve(null) },
      store: {
        ...store,
        findOwnedBooking: () =>
          Promise.resolve({ _id: bookingId, rideId, passengerId, status: 'completed' }),
      },
    });
    await expect(
      completedService.getBookingTracking({
        passengerId: passengerId.toHexString(),
        bookingId: bookingId.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('socket ride:join joins room ONLY when server authorization succeeds', async () => {
    const rideId = newId();
    const listeners = new Map<string, (payload: unknown, ack?: (res: RoomAck) => void) => void>();
    const join = jest.fn(() => Promise.resolve());
    const leave = jest.fn(() => Promise.resolve());

    const socket = {
      data: { auth: { userId: newId(), role: 'passenger' as const, sessionId: newId() } },
      on: (event: string, listener: (payload: unknown, ack?: (res: RoomAck) => void) => void) => {
        listeners.set(event, listener);
      },
      join,
      leave,
    };

    const authorize = jest
      .fn<
        () => Promise<
          { allowed: true; rideId: string } | { allowed: false; reason: 'not_authorized' }
        >
      >()
      .mockResolvedValueOnce({ allowed: false, reason: 'not_authorized' })
      .mockResolvedValueOnce({ allowed: true, rideId });

    registerTrackingRoomHandlers(socket, { authorizeRideRoomJoin: authorize });

    // Unauthorized attempt must NOT join room.
    const deniedAck = await new Promise<RoomAck>((resolve) => {
      listeners.get('ride:join')?.({ ride_id: rideId }, resolve);
    });
    expect(deniedAck).toEqual({ ok: false, reason: 'not_authorized' });
    expect(join).not.toHaveBeenCalled();

    // Authorized attempt joins `ride:{rideId}`.
    const okAck = await new Promise<RoomAck>((resolve) => {
      listeners.get('ride:join')?.({ ride_id: rideId }, resolve);
    });
    expect(okAck).toEqual({ ok: true });
    expect(join).toHaveBeenCalledWith(`ride:${rideId}`);
  });
});
