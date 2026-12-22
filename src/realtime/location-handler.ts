import type { Namespace, Socket } from 'socket.io';
import type { LocationIngestionService } from '../modules/tracking/location-ingestion.service.js';
import { rideRoom } from './rooms.js';
import type { AuthenticatedSocketData } from './socket-server.js';

export interface LocationAck {
  ok: boolean;
  reason?: string;
}

/**
 * Wires the `driver:location` socket event onto an authenticated `/rides` socket.
 * Accepted updates are broadcast strictly to `ride:{rideId}` as sanitized `ride:location`
 * payloads (never echoing raw device input).
 */
export function registerDriverLocationHandler(
  socket: Socket,
  ridesNamespace: Namespace,
  ingestion: LocationIngestionService,
): void {
  socket.on('driver:location', (rawPayload: unknown, ack?: (response: LocationAck) => void) => {
    const auth = (socket.data as AuthenticatedSocketData).auth;
    void ingestion
      .ingest({ userId: auth.userId, role: auth.role, rawPayload })
      .then((result) => {
        if (!result.accepted) {
          ack?.({ ok: false, reason: result.reason });
          return;
        }
        ridesNamespace.to(rideRoom(result.location.rideId)).emit('ride:location', {
          ride_id: result.location.rideId,
          lat: result.location.lat,
          lng: result.location.lng,
          speed: result.location.speed,
          bearing: result.location.bearing,
          ts: result.location.ts,
        });
        ack?.({ ok: true });
      })
      .catch(() => {
        ack?.({ ok: false, reason: 'internal_error' });
      });
  });
}
