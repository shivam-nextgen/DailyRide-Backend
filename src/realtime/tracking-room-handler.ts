import { z } from 'zod';
import { Types } from 'mongoose';
import type { TrackingAuthService } from '../modules/tracking/tracking-auth.service.js';
import { rideRoom } from './rooms.js';
import type { AuthenticatedSocketData } from './socket-server.js';

const rideRoomPayloadSchema = z
  .object({
    ride_id: z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid ride_id'),
  })
  .strict();

export interface RoomAck {
  ok: boolean;
  reason?: string;
}

export interface RoomSocketLike {
  data: Partial<AuthenticatedSocketData>;
  on(event: string, listener: (payload: unknown, ack?: (res: RoomAck) => void) => void): unknown;
  join(room: string): Promise<void> | void;
  leave(room: string): Promise<void> | void;
}

/**
 * Registers server-authorized `ride:join` and `ride:leave` handlers on an authenticated socket.
 * Never trusts client-supplied `ride_id` without checking booking/driver authorization first.
 */
export function registerTrackingRoomHandlers(
  socket: RoomSocketLike,
  trackingAuth: Pick<TrackingAuthService, 'authorizeRideRoomJoin'>,
): void {
  socket.on('ride:join', (rawPayload: unknown, ack?: (response: RoomAck) => void) => {
    const auth = socket.data.auth;
    if (!auth) {
      ack?.({ ok: false, reason: 'unauthorized' });
      return;
    }

    const parsed = rideRoomPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      ack?.({ ok: false, reason: 'invalid_ride_id' });
      return;
    }

    void trackingAuth
      .authorizeRideRoomJoin({
        userId: auth.userId,
        role: auth.role,
        rideId: parsed.data.ride_id,
      })
      .then(async (result) => {
        if (!result.allowed) {
          ack?.({ ok: false, reason: result.reason });
          return;
        }
        await socket.join(rideRoom(result.rideId));
        ack?.({ ok: true });
      })
      .catch(() => {
        ack?.({ ok: false, reason: 'internal_error' });
      });
  });

  socket.on('ride:leave', (rawPayload: unknown, ack?: (response: RoomAck) => void) => {
    const parsed = rideRoomPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      ack?.({ ok: false, reason: 'invalid_ride_id' });
      return;
    }
    void Promise.resolve(socket.leave(rideRoom(parsed.data.ride_id)))
      .then(() => ack?.({ ok: true }))
      .catch(() => ack?.({ ok: false, reason: 'internal_error' }));
  });
}
