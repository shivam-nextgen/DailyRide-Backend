---
name: pre-pr-verify
description: >-
  Use this skill before completing any task, refactoring, or opening a pull
  request in DailyRide-Backend to run formatting, linting, typechecking, OpenAPI
  validation, build, unit tests, and database/Redis integration verification.
---

# DailyRide-Backend Pre-PR Verification Checklist

Run these checks in order after your final edit. Never consider work done while any gate fails.

## 1. Static Checks & Build

```bash
npm run format:check
npm run lint
npm run typecheck
npm run openapi:lint
npm run openapi:coverage
npm run build
```

If formatting fails, run `npm run format` and re-run `npm run format:check`.

## 2. Architecture & Hygiene Spot Checks

- Verify zero relative imports into `src/` from `src/modules/`, `tools/`, or `tests/` (`@/*` with `.js` extensions only).
- Verify zero `z.enum(...)` definitions inside module `models/` or `helpers/` (`src/types/enums.ts` owns all shared enums).
- Verify no cross-module deep imports (only `@/modules/<domain>/index.js`).
- Keep files modular and readable (`<= 400` lines target).

## 3. Automated Test Suites

Run the full unit suite first:

```bash
npm test -- --runInBand
```

When Docker / MongoDB (`27017`) and Redis (`6379`) are available, run live integration, index, and E2E suites:

```bash
npm run db:setup
npm run redis:setup
npm run db:indexes:verify
npm run test:integration -- --runInBand
npm run test:e2e -- --runInBand
```

If local MongoDB/Redis services are offline, report clearly in the task summary which suites were skipped and why.
