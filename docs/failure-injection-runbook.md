# Daily Ride Failure-Injection & Chaos Drill Runbook (I06)

> **Status:** Automated unit resilience assertions pass (`tests/unit/resilience/failure-injection.test.ts`). **Live staging chaos drills are PENDING** (cannot be executed inside the offline sandbox).

## Staging Failure-Injection Scenarios

| Scenario                  | Injection Command / Action                                        | Expected System Behavior                                                                                                | Verification Check                                  | Live Drill Status |
| ------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------- |
| MongoDB primary election  | `rs.stepDown(30)` on staging primary during active bookings       | Transient errors retried or returned cleanly; zero lost committed writes; zero oversell                                 | Run H03 reconciliation (`totalDiscrepancies === 0`) | _PENDING_         |
| Redis interruption        | Pause/restart Redis container for 30s                             | Fail-closed `createRouteLimit` returns `503 + Retry-After`; `/health/ready` reports down; auto-reconnects when back     | Verify recovery without process restart             | _PENDING_         |
| BullMQ worker restart     | Send `SIGTERM` to worker mid-batch                                | In-flight jobs drain; stalled jobs recover via `lockDuration`/`stalledInterval`; idempotent `jobId` prevents duplicates | Inspect DLQ & `outboxEvents`                        | _PENDING_         |
| External provider timeout | Block outbound egress / inject 5s+ delay to Maps / SMS / Razorpay | Abort timeout triggers; breaker trips after threshold; retries stop on non-retryable 4xx                                | Confirm fallback/error codes, no hung sockets       | _PENDING_         |
| API task termination      | Send `SIGTERM` to API container under load                        | Socket.IO emits `server:shutdown`, closes cleanly, HTTP drains in-flight requests within 10s shutdown timeout           | Zero 5xx spike beyond graceful drain                | _PENDING_         |
