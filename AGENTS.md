---
description: Daily Ride Backend coding standards, module architecture, DRY rules, realtime/bootstrap wiring, and million-user scale invariants.
---

# DailyRide-Backend Engineering Standards

Daily Ride is built as a **Modular Monolith engineered for million-user scale**: fast MVP shipping with strict module boundaries, clean separation of concerns, and zero compromises on concurrency, money safety, or MongoDB/Node.js performance.

## 1. Module Directory Structure (`src/modules/<domain>/`)

Every feature module follows this standardized layout:

```text
src/modules/<domain>/
├── index.ts                 # Public API boundary ONLY (router factory, module builder, public service & DTO exports)
├── routes/                  # Thin flat Express routers (NO nested router.use(), NO business logic, NO DB queries)
├── controllers/             # HTTP adapters ONLY (extract req -> call service -> return successBody; ZERO Mongoose)
├── services/                # Business rules, state machines, transaction boundaries (1 file per sub-service)
├── repositories/            # ALL Mongoose queries, .lean(), projections, atomic updates, { session }
├── models/                  # Mongoose schemas, schema hooks, and field definitions ONLY (NO services/validations)
├── validations/             # Zod schemas + z.output<typeof ...> input types (1 file per service/domain area)
├── interfaces/              # ALL module DTOs (*Dto), union types, service & repository interfaces
└── helpers/                 # Optional: pure domain math/policies/mappers ONLY (create only if needed; no empty folders)
```

- **Do NOT** put Zod schemas inside `.routes.ts`, `.service.ts`, `.model.ts`, or `helpers/`.
- **Do NOT** put persistent/shared `z.enum(...)` definitions inside `models/` or `helpers/` — define every enum once in `@/types/enums.js` via `defineEnum(...)` and register it in `tests/unit/shared/ids-enums.test.ts`.
- **Do NOT** put business services or HTTP handlers inside `.model.ts` or `.routes.ts`.
- **Do NOT** create module-local `utils/` folders; generic cross-cutting utilities live in `@/utils/`.

## 2. Imports, Path Aliases & Boundaries

- **Cross-module & shared-layer imports (`src/`, `tools/`, `tests/`):** Always use `@/*` (e.g., `@/utils/pagination.js`, `@/database/index.js`, `@/modules/wallet/index.js`) with `.js` extensions (`NodeNext` ESM). Never use `../../` or `../../../` into `src/` (only test-to-test or `tools/` YAML loading helpers may use relative paths).
- **Same-module imports:** Use direct relative paths (`../repositories/booking.repository.js`, `../interfaces/booking.interface.js`). **Never** import `./index.js` from inside the same module (prevents circular ESM/Mongoose dependencies).
- **Public-gate rule:** Cross-module imports must go through `@/modules/<domain>/index.js` — **never** reach into another module's `models/`, `repositories/`, `validations/`, `controllers/`, or `helpers/`.
- **Dependency direction:** Flow strictly downward: `routes -> controllers -> services -> repositories -> models`. Shared layers (`config/`, `types/`, `errors/`, `database/`, `utils/`, `services/`) must **never** import from `modules/` or `middlewares/`.
- **App & Bootstrap Wiring:** Keep `src/app.ts` thin. Register routers in `src/modules/index.ts`, compose HTTP service graphs in `src/bootstrap/container.ts`, register Socket.IO namespaces/features in `src/bootstrap/realtime.ts`, and register BullMQ queues/workers in `src/bootstrap/workers.ts`.

## 3. DRY Rules & Shared Primitives

Before writing a helper, check `@/database/`, `@/middlewares/`, and `@/utils/`:

- **MongoDB / DB helpers (`@/database/`):** Reuse `assertObjectId`, `isDuplicateKeyError`, `runInTransaction`, `paginateModelQuery`, `insertOutboxEventIdempotent`, `createSchema`, `createAppendOnlySchema`, `geoPointSchema`, `paiseField`, `enumField`, `refField`, `countField`. Never copy-paste `DUPLICATE_KEY = 11000` or `runInTransaction`.
- **HTTP / Route helpers (`@/middlewares/` & `@/utils/`):** Reuse `getAuthenticatedUserId`, `getAuthenticatedAdminId`, `validateBody` / `validateQuery` / `validateParams`, `successBody`, and `pageQuerySchema` / `paginated` (`{ items, pagination }`).
- **Resilience & Crypto & Geo (`@/utils/`):** Reuse shared `withRetryTimeout`, `normalizeMobile`, `haversineDistanceMeters`, `encodePolyline`, `isLngLat`, `parseInput`.

## 4. Naming, Types, File Size & Documentation

- **Files:** `kebab-case` with role suffix (`<name>.routes.ts`, `<name>.controller.ts`, `<name>.service.ts`, `<name>.repository.ts`, `<name>.model.ts`, `<name>.validation.ts`, `<name>.interface.ts`, `<name>.helper.ts`).
- **Cohesive File Size:** Keep source files concise (target `<= 400` lines). Split large `interfaces/` into pure type sub-files re-exported via a barrel, and extract mappers/policies into `helpers/` or separate sub-services before files grow unwieldy.
- **Strict TypeScript (`exactOptionalPropertyTypes: true`):** Declare optional properties explicitly as `foo?: string | undefined` and omit `undefined` keys when building patch objects (`...(x !== undefined ? { x } : {})`).
- **Services:** Factory functions `create<Domain>Service(deps)` returning typed service interfaces from `interfaces/`.
- **DTOs:** Uniformly suffix public response shapes with `*Dto` (e.g., `RideDto`, `BookingDto`, `UserDto`).
- **Pagination:** Always return `paginated(items, buildPageMeta(query, total))` (`{ items, pagination }`) or cursor pagination (`takePage`).
- **JSDoc:** Every exported function, interface, service method, repository method, and non-obvious domain invariant/constant must have a concise `/** ... */` JSDoc comment explaining purpose and any concurrency/money/state-machine constraints.

## 5. Million-User Scale & MongoDB / Node.js Invariants

- **Flat routers for OpenAPI:** Keep Express routers flat (`router.get(...)`, never `router.use('/sub', child)`), register every router in `src/modules/index.ts`, export `inert<Name>Dependencies()`, and keep `src/docs/openapi.yaml` in 1:1 parity (`npm run openapi:coverage`).
- **Money & Time:** Money is always integer `Paise` (`BigInt` intermediate math for splits/percentages); timestamps are UTC `Date`s.
- **MongoDB performance:** Use `.lean()` and strict projections on read queries, keep documents bounded (no unbounded arrays), design compound indexes in `src/database/indexes/definitions.ts` (never schema `autoIndex`), and never hold MongoDB transactions open across external HTTP calls (Maps, SMS, Razorpay, R2).
- **Concurrency & Idempotency:** Use atomic conditional updates (`findOneAndUpdate` with state preconditions) and idempotency keys—never "read in JS -> check -> write".
- **Event loop & Realtime:** Never block the Node.js event loop; offload heavy or async work to BullMQ workers (`src/worker.ts` / `src/bootstrap/workers.ts`), keep hot GPS telemetry in Redis, and implement Socket.IO features only inside `src/realtime/`.

## 6. Verification Gate

Every change must leave `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run openapi:lint`, `npm run openapi:coverage`, relevant Jest tests (`npm test -- --runInBand`), and `npm run build` passing. Never relax or delete existing test assertions to bypass a mismatch — update stale expectations only to match verified architecture changes.
