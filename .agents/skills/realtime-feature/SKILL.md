---
name: realtime-feature
description: >-
  Use this skill whenever adding a new Socket.IO namespace, room channel, or
  real-time event handler (such as ride chat, parcel/delivery tracking, or live
  notifications) in DailyRide-Backend under src/realtime/.
---

# DailyRide-Backend Realtime Feature Guide

Follow these steps to add any new real-time capability on top of `src/realtime/`.

## 1. Check Shared Transport Primitives First

Inspect `src/realtime/index.ts` before adding new utilities:

- Auth middleware: `createSocketAuthMiddleware` / `createAdminSocketAuthMiddleware`
- Event wrapper: `registerValidatedEvent` and `getSocketAuth` (`src/realtime/core/event-adapter.helper.ts`)
- Rooms & origins: `rideRoom`, `chatRoom`, `deliveryRoom`, `userRoom`, `isSocketOriginAllowed` (`src/realtime/core/rooms.ts`)
- Broadcasting: `createNamespacePublisher` (`src/realtime/publishers/realtime-publisher.ts`)

## 2. Implementation Sequence

1. **Validations (`src/realtime/validations/<feature>.validation.ts`):**
   - Define strict Zod schemas for every incoming event payload (`z.object(...)` with `.strict()` or bounded strings/coordinates/IDs).
2. **Rooms (`src/realtime/core/rooms.ts`):**
   - Reuse existing room builders (`chatRoom`, `deliveryRoom`, `rideRoom`, `userRoom`) or add a canonical prefix helper here.
3. **Feature Plugin (`src/realtime/features/<feature>.feature.ts`):**
   - Export `create<Feature>Feature(deps): RealtimeFeature`.
   - Inside `register(socket, namespace)`, register every event using `registerValidatedEvent({ socket, event, schema, invalidPayloadReason, handler })`.
   - Verify membership/authorization via a domain service injected from `@/modules/<domain>/index.js` before `socket.join(...)` or emitting.
   - Emit only sanitized server-constructed objects with explicit timestamps; return `{ ok: true }` or `{ ok: false, reason }` via ack.
4. **Public Barrel (`src/realtime/index.ts`):**
   - Export the new feature factory, any new DTO/interface types (`src/realtime/interfaces/realtime.interface.ts`), room helpers, and validation schemas.
5. **Bootstrap Wiring (`src/bootstrap/realtime.ts`):**
   - Pass the domain dependencies and register the feature in `createRealtimeServer({ ..., features: [...] })` (or configure an additional `RealtimeNamespaceSpec` if it requires its own namespace).
6. **Tests (`tests/unit/realtime/` & `tests/integration/`):**
   - Add unit tests verifying room auth denial/approval, payload validation rejection, and sanitized broadcast shapes.
   - Run `tests/unit/realtime/*`, `npm run typecheck`, `npm run lint`, and (with Redis running) `tests/integration/socket-server.test.ts` and `tests/integration/socket-redis-adapter.test.ts`.
