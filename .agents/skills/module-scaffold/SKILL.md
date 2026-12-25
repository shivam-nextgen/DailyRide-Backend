---
name: module-scaffold
description: >-
  Use this skill whenever creating a new backend module, adding an endpoint, or
  refactoring an existing module in DailyRide-Backend to match the standardized
  routes/controllers/services/repositories/models/validations/interfaces layout.
---

# DailyRide-Backend Module Scaffold & Refactor Guide

Follow this exact sequence whenever building or refactoring a feature module under `src/modules/<domain>/`.

## 1. Module Folder Layout

Create only the folders the module actually uses (`helpers/` is optional):

```text
src/modules/<domain>/
├── index.ts
├── routes/<domain>.routes.ts
├── controllers/<domain>.controller.ts
├── services/<domain>.service.ts
├── repositories/<domain>.repository.ts
├── models/<domain>.model.ts
├── validations/<domain>.validation.ts
├── interfaces/<domain>.interface.ts
└── helpers/                               # optional: pure domain math/mappers/policies only
```

Keep each file focused and concise (`<= 400` lines). If a domain has multiple sub-areas, split into `<area>.service.ts`, `<area>.validation.ts`, and focused interface files re-exported from `interfaces/<domain>.interface.ts`.

## 2. Step-by-Step Build Order

1. **Enums & IDs (`@/types/`):**
   - Add any persistent or shared domain enums to `src/types/enums.ts` using `defineEnum(...)` and register their names in `tests/unit/shared/ids-enums.test.ts`. Never define `z.enum(...)` inside `models/` or `helpers/`.
   - Reuse branded IDs (`UserId`, `RideId`, `BookingId`, etc.) and `idSchema` from `@/types/ids.js`.
2. **Interfaces (`interfaces/<domain>.interface.ts`):**
   - Define `*Dto` response shapes, service/repository interfaces, and command/query payloads.
   - Respect `exactOptionalPropertyTypes: true` (`field?: Type | undefined`).
3. **Validations (`validations/<domain>.validation.ts`):**
   - Define Zod schemas and export inferred types (`z.output<typeof ...>`).
   - Reuse `idSchema` (`@/types/ids.js`) and `pageQuerySchema` / `cursorQuerySchema` (`@/utils/pagination.js`).
4. **Models (`models/<domain>.model.ts`):**
   - Build schemas exclusively with `createSchema()` or `createAppendOnlySchema()` from `@/database/schema-conventions.js`.
   - Keep schemas pure (no services, no Zod schemas). Register all new indexes in `src/database/indexes/definitions.ts` (never `autoIndex`).
5. **Repositories (`repositories/<domain>.repository.ts`):**
   - Encapsulate all Mongoose reads/writes; accept optional `session?: ClientSession`.
   - Use `.lean()` and strict projections on read queries; use atomic `findOneAndUpdate` preconditions for state transitions.
   - Reuse `assertObjectId`, `isDuplicateKeyError`, `runInTransaction`, `paginateModelQuery`, and `insertOutboxEventIdempotent` from `@/database/`.
6. **Services (`services/<domain>.service.ts`):**
   - Export `create<Domain>Service(deps)` returning the typed service interface.
   - Keep external HTTP calls (Maps, Razorpay, SMS, R2) outside MongoDB transactions.
   - Add concise `/** ... */` JSDoc on exported functions, interfaces, and methods.
7. **Controllers (`controllers/<domain>.controller.ts`):**
   - Export `create<Domain>Controller(service)` returning named Express handler methods.
   - Read `getAuthenticatedUserId(req)` / `getAuthenticatedAdminId(req)` from `@/middlewares/request-auth.js`, call the service, and return `res.status(...).json(successBody(...))`. Zero Mongoose imports.
8. **Routes (`routes/<domain>.routes.ts`):**
   - Export `create<Domain>Router(deps)` and `inert<Domain>Dependencies()`.
   - Keep routers **flat** (plain string paths, no nested `router.use('/x', child)` so `tools/openapi-coverage.ts` stays accurate).
9. **Public Barrel (`index.ts`):**
   - Export only the module's router factory, `inert*Dependencies`, service factories/builders, and public interfaces/`*Dto` types. Never export `.model.ts`, `.repository.ts`, or `.controller.ts` for external consumption.
10. **Wire & Document:**
    - Register the router in `src/modules/index.ts` (`createRouteRegistry`) and service wiring in `src/bootstrap/container.ts` (workers in `src/jobs/queues.ts` + `src/bootstrap/workers.ts`, realtime in `src/bootstrap/realtime.ts`). Keep `src/app.ts` thin.
    - Document every route in `src/docs/openapi.yaml` (matching `operationId`, `tags`, `2xx`, and `4xx`/`5xx` responses).

## 3. Verification

Run before finishing (all imports use `@/*` with `.js` extensions):

```bash
npm run format:check
npm run lint
npm run typecheck
npm run openapi:lint
npm run openapi:coverage
npm test -- --runInBand
npm run build
```
