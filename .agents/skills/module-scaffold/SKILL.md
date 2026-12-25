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
└── helpers/                               # optional: pure domain rules only
```

## 2. Step-by-Step Build Order

1. **Interfaces (`interfaces/<domain>.interface.ts`):**
   - Define `*Dto` response shapes, service/repository interfaces, and command/query payloads.
   - Reuse branded IDs (`UserId`, `RideId`, `BookingId`, etc.) and enums from `@/types/*`.
2. **Validations (`validations/<domain>.validation.ts`):**
   - Define Zod schemas and export inferred types (`z.output<typeof ...>`).
   - Reuse `idSchema` (`@/types/ids.js`) and `pageQuerySchema` / `cursorQuerySchema` (`@/utils/pagination.js`).
3. **Models (`models/<domain>.model.ts`):**
   - Build schemas exclusively with `createSchema()` or `createAppendOnlySchema()` from `@/database/schema-conventions.js`.
   - Keep schemas pure (no services, no Zod schemas). Add any new indexes as a new versioned migration in `src/database/indexes/definitions.ts`.
4. **Repositories (`repositories/<domain>.repository.ts`):**
   - Encapsulate all Mongoose reads/writes; accept optional `session?: ClientSession`.
   - Use `.lean()` and projections on read queries; use atomic conditional updates for state transitions.
   - Reuse `assertObjectId`, `isDuplicateKeyError`, `runInTransaction`, `paginateModelQuery`, and `insertOutboxEventIdempotent` from `@/database/`.
5. **Services (`services/<domain>.service.ts`):**
   - Export `create<Domain>Service(deps)` returning the typed service interface.
   - Keep external I/O (Maps, Razorpay, SMS, R2) outside MongoDB transactions.
   - Add concise JSDoc on exported functions and interface methods.
6. **Controllers (`controllers/<domain>.controller.ts`):**
   - Export `create<Domain>Controller(service)` returning named Express handler methods.
   - Read `getAuthenticatedUserId(req)` / `getAuthenticatedAdminId(req)` from `@/middlewares/request-auth.js`, extract validated input, call service, and return `res.status(...).json(successBody(...))`. Zero Mongoose imports.
7. **Routes (`routes/<domain>.routes.ts`):**
   - Export `create<Domain>Router(deps)` and `inert<Domain>Dependencies()`.
   - Keep routers **flat** (plain string paths, no nested `router.use('/x', child)` so `tools/openapi-coverage.ts` passes).
8. **Public Barrel (`index.ts`):**
   - Export only the module's router factory, `inert*Dependencies`, service factory/builder, and public interfaces/`*Dto` types. Never export `.model.ts` or `.repository.ts` for external consumption.
9. **Wire & Document:**
   - Register the router in `src/modules/index.ts` (`createRouteRegistry`) and module wiring in `src/app.ts` / `src/bootstrap/`.
   - Document every route in `src/docs/openapi.yaml` (matching `operationId`, `tags`, `2xx`, and `4xx`/`5xx` responses).

## 3. Verification

Run before finishing:

```bash
npm run format:check
npm run lint
npm run typecheck
npm run openapi:lint
npm run openapi:coverage
npm run build
```

And run the relevant Jest unit/integration/e2e tests.
