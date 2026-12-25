import type { Namespace } from 'socket.io';
import type { RealtimePublisher } from '../interfaces/realtime.interface.js';
import { ADMIN_ROOM, userRoom } from '../core/rooms.js';

/** Creates a lightweight `RealtimePublisher` scoped to a Socket.IO namespace. */
export function createNamespacePublisher(namespace: Namespace): RealtimePublisher {
  return {
    emitToUser(userId, event, payload) {
      namespace.to(userRoom(userId)).emit(event, payload);
    },

    emitToRoom(room, event, payload) {
      namespace.to(room).emit(event, payload);
    },

    emitToAdmin(event, payload) {
      namespace.to(ADMIN_ROOM).emit(event, payload);
    },
  };
}

/** No-op `RealtimePublisher` for offline tests or CLI contexts without a running gateway. */
export function createNoopRealtimePublisher(): RealtimePublisher {
  return {
    emitToUser: () => undefined,
    emitToRoom: () => undefined,
    emitToAdmin: () => undefined,
  };
}
