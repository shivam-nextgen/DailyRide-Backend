---
description: Rules for building, authenticating, rate-limiting, and scaling Socket.IO features in src/realtime/.
---

# Realtime Architecture Rules (`src/realtime/`)

All Socket.IO features (tracking, future chat, delivery updates, admin feeds) live behind `@/realtime/index.js` and follow strict plugin boundaries.

1. **Directory Roles:**
   - `core/`: Shared transport primitives (`connection-tracker.ts`, `event-adapter.helper.ts`, `redis-adapter.ts`, `rooms.ts`, `socket-auth.middleware.ts`). Do not put domain-specific business rules here.
   - `features/`: One modular plugin file per domain capability (`<name>.feature.ts`) implementing `RealtimeFeature` (`{ name, register(socket, namespace) }`).
   - `validations/`: Zod schemas for incoming WebSocket payloads (`<name>.validation.ts`).
   - `publishers/`: Fire-and-forget broadcast helpers (`realtime-publisher.ts`) called from application services/workers via `@/realtime/index.js`.
   - `gateway/`: Server & namespace bootstrap (`realtime-gateway.ts`). Never import Mongoose models here.
2. **Mandatory Event Safety:**
   - Register every socket event with `registerValidatedEvent(...)` (`@/realtime/core/event-adapter.helper.js`) so auth extraction (`getSocketAuth`), Zod validation, ack normalization (`SocketAck`), and error handling are uniform.
   - Enforce connection limits (`SocketConnectionTracker`) and CORS origin checks (`isSocketOriginAllowed`) in gateway/namespace middleware — never bypassHandshake auth.
   - Never join a socket room without first calling an authorization service (`authorize*RoomJoin`) that verifies ownership/participation in the ride, chat, or delivery.
   - Broadcast only sanitized server-built payloads — never re-emit raw client payloads into rooms.
3. **Room Naming & Wiring:**
   - Add canonical room helpers (`ride:{id}`, `chat:{id}`, `delivery:{id}`, `user:{id}`) in `src/realtime/core/rooms.ts`.
   - Re-export new features, schemas, and room helpers through `src/realtime/index.ts`.
   - Wire new features into the server in `src/bootstrap/realtime.ts` using domain service dependencies from `@/modules/<domain>/index.js`.
4. **Testing:**
   - Cover payload schemas, auth middleware, Redis adapter pub/sub, and room authorization with unit tests under `tests/unit/realtime/` and integration coverage in `tests/integration/socket-server.test.ts` / `socket-redis-adapter.test.ts`.
