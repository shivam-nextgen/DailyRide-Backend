---
description: Rules for writing, organizing, and maintaining Jest unit, integration, and E2E tests.
---

# DailyRide-Backend Testing Rules (`tests/`)

1. **Path Aliases Only:**
   - Always import application code from `@/*` with `.js` extensions (e.g., `import { AppError } from '@/errors/app-error.js';`).
   - Never import application files via `../../src/...` or `../../../src/...`. (Relative imports are only allowed to test support helpers like `../support/fixtures.js` or `tools/` scripts where required.)
2. **Test Placement & Isolation:**
   - `tests/unit/`: Zero external MongoDB/Redis dependencies. Use in-memory repositories/mocks typed against module `interfaces/`, keeping unit suites fast and deterministic.
   - `tests/integration/`: Live MongoDB and Redis suites (`npm run test:integration`). Clean up collections/keys in hooks and avoid shared mutable state between tests.
   - `tests/e2e/`: Full HTTP/worker smoke tests (`npm run test:e2e`).
3. **Contract & Invariant Integrity:**
   - Keep `tests/unit/route-coverage.test.ts` strict: every new HTTP endpoint must be registered in `src/modules/index.ts` and documented 1:1 in `src/docs/openapi.yaml`.
   - Keep `tests/unit/shared/ids-enums.test.ts` updated whenever a new enum is added to `src/types/enums.ts`.
   - Keep `tests/unit/database/indexes.test.ts` aligned with `src/database/indexes/definitions.ts`.
   - Never skip tests, relax assertions, or weaken error-code checks to silence failures; fix the root mismatch cleanly.
4. **Windows Sandbox Note:**
   - Pure unit tests run in standard sandbox mode (`npm test -- --runInBand`), whereas suites binding `127.0.0.1` loopback listeners (`supertest` / local HTTP stubs) require socket access when run under restricted sandboxes. Always close HTTP servers, timers, BullMQ queues, and Redis clients cleanly in `afterAll`/`afterEach` so Jest exits without `--forceExit`.
