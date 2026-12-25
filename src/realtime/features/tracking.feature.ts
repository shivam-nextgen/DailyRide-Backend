import type { Namespace, Socket } from 'socket.io';
import type { LocationIngestionService, TrackingAuthService } from '@/modules/tracking/index.js';
import { registerValidatedEvent } from '../core/event-adapter.helper.js';
import { rideRoom } from '../core/rooms.js';
import type { RealtimeFeature, RoomSocketLike } from '../interfaces/realtime.interface.js';
import { rideRoomPayloadSchema } from '../validations/tracking-room.validation.js';

/**
 * Registers server-authorized `ride:join` and `ride:leave` handlers onto an authenticated socket.
 * Never joins a room without verifying booking/driver authorization first.
 */
export function registerTrackingRoomHandlers(
  socket: RoomSocketLike,
  trackingAuth: Pick<TrackingAuthService, 'authorizeRideRoomJoin'>,
): void {
  registerValidatedEvent({
    socket,
    event: 'ride:join',
    schema: rideRoomPayloadSchema,
    invalidPayloadReason: 'invalid_ride_id',
    async handler({ auth, payload }) {
      const result = await trackingAuth.authorizeRideRoomJoin({
        userId: auth.userId,
        role: auth.role,
        rideId: payload.ride_id,
      });
      if (!result.allowed) {
        return { ok: false, reason: result.reason };
      }
      await socket.join(rideRoom(result.rideId));
      return { ok: true };
    },
  });

  registerValidatedEvent({
    socket,
    event: 'ride:leave',
    schema: rideRoomPayloadSchema,
    invalidPayloadReason: 'invalid_ride_id',
    async handler({ payload }) {
      await socket.leave(rideRoom(payload.ride_id));
      return { ok: true };
    },
  });
}

/**
 * Wires the `driver:location` socket event onto an authenticated user namespace socket.
 * Validated GPS fixes are broadcast strictly to `ride:{rideId}` as sanitized `ride:location`
 * payloads (never echoing raw client input).
 */
export function registerDriverLocationHandler(
  socket: Socket,
  ridesNamespace: Namespace,
  ingestion: LocationIngestionService,
): void {
  registerValidatedEvent({
    socket,
    event: 'driver:location',
    async handler({ auth, payload }) {
      const result = await ingestion.ingest({
        userId: auth.userId,
        role: auth.role,
        rawPayload: payload,
      });
      if (!result.accepted) {
        return { ok: false, reason: result.reason };
      }
      ridesNamespace.to(rideRoom(result.location.rideId)).emit('ride:location', {
        ride_id: result.location.rideId,
        lat: result.location.lat,
        lng: result.location.lng,
        speed: result.location.speed,
        bearing: result.location.bearing,
        ts: result.location.ts,
      });
      return { ok: true };
    },
  });
}

/** Creates the live ride-tracking `RealtimeFeature` plugin mounted onto `/rides`. */
export function createTrackingFeature(deps: {
  trackingAuth: Pick<TrackingAuthService, 'authorizeRideRoomJoin'>;
  locationIngestion: LocationIngestionService;
}): RealtimeFeature {
  return {
    name: 'tracking',
    register(socket, namespace) {
      registerTrackingRoomHandlers(socket, deps.trackingAuth);
      registerDriverLocationHandler(socket, namespace, deps.locationIngestion);
    },
  };
}
