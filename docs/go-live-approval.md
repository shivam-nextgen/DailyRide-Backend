# Daily Ride Backend — Go-Live Approval Dossier (I09)

> **Launch Verdict:** **NOT YET GO-LIVE READY (CODE FOUNDATION COMPLETE — PENDING LIVE INFRA, WIRING & SIGN-OFF GATES)**
>
> All small-task engineering deliverables across **Phases A–I** have been implemented as modular, typed, tested building blocks (**100 OpenAPI routes**, index migrations **`v1`–`v18`**). Final production launch **must NOT proceed** until every blocking pre-launch gate listed in Section 2 is closed and signed off.

## 1. Completed Engineering Summary (Phases A–I)

| Phase           | Scope                                                                                                                                                                                                                                                | Status                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| A (`A01`–`A12`) | Express 5 bootstrap, strict env, AppError, Pino redaction, Helmet/CORS/rate-limit, Mongo/Redis lifecycles, CI, OpenAPI 3.1 + route coverage                                                                                                          | Implemented                             |
| B (`B01`–`B07`) | Shared primitives, schema conventions, versioned indexes, admin RBAC/audit, catalog, service areas, versioned city config                                                                                                                            | Implemented                             |
| C (`C01`–`C09`) | OTP adapter (+ test-only Evolution adapter), JWT sessions, single-role rule, profiles, KYC uploads/review, vehicles (Bike 1-seat rule)                                                                                                               | Implemented                             |
| D (`D01`–`D08`) | Maps adapter/breaker/quota, geocoding, route geometry, service-area eligibility, ride create/publish, recurring rides, lifecycle, detour policy                                                                                                      | Implemented                             |
| E (`E01`–`E06`) | Candidate search, route matching, segment fare quote, segment capacity bins, atomic reservation, search availability projection                                                                                                                      | Implemented                             |
| F (`F01`–`F14`) | Append-only wallet ledger, holds, Razorpay top-up + webhook/outbox, booking quote/orchestration, approvals, cancellations, pickup OTP, drop/final fare, settlement, commission, driver payouts                                                       | Implemented                             |
| G (`G01`–`G10`) | Socket.IO server, Redis adapter, GPS ingestion/throttle, tracking auth, 30-day trail retention & ETA, BullMQ runtime, notifications (`en`/`hi`/`gu`), reviews, support tickets, SOS workflows                                                        | Implemented                             |
| H (`H01`–`H08`) | Admin config APIs, admin ops APIs (incl. atomic review moderation fix), 5-domain reconciliation, bounded CSV exports, observability metrics/Sentry seam/alerts, backup runbook, security hardening/MFA policy, contract alignment suite              | Implemented                             |
| I (`I01`–`I09`) | Baseline performance profile, k6 API load script, Socket.IO 10k harness, concurrency invariant tests, soak/burst script, failure-injection unit suite & chaos runbook, multi-stage Dockerfile & deploy runbook, Surat launch checklist, this dossier | Artifacts complete; live drills pending |

## 2. Mandatory Blocking Gates Before Production Traffic

### A. Code & Runtime Wiring Seams (Must Wire & E2E Test)

1. `src/modules/rides/ride.service.ts`: call `capacityService.initializeRideSegments(...)` on ride publish.
2. `src/modules/rides/ride.service.ts`: call `driverCancellationService.cancelRideBookings(...)` on driver ride cancel.
3. `src/server.ts`: attach `registerDriverLocationHandler`, `registerTrackingRoomHandlers`, and `onSample -> trackingPersistence.recordSample` inside `createRealtimeServer({ onConnection })`.
4. Worker entrypoint: register BullMQ processors (`expirePendingBookings`, `releaseExpiredHolds`, `settleCompletedBooking`, `outbox-dispatch`, `recurring-rides`, `notifications`, `reconciliation`).
5. Admin login: wire `src/modules/admin/mfa-policy.ts` once admin TOTP enrollment fields are stored in `admins`.
6. Rate limiting: add Redis-backed `createRouteLimit` to booking create, top-up create-order, payout requests, support ticket create, and SOS trigger.
7. Metrics scrape: expose network-restricted/authenticated `/metrics` endpoint and wire counter increments + real `@sentry/node` transport.

### B. Real External Production Providers (Replace Test/Fake Adapters)

1. **SMS / OTP:** Real `MSG91` or `Twilio` adapter with approved TRAI DLT templates (`SMS_PROVIDER=fake|evolution` is rejected in production).
2. **Malware Scanning:** Replace `NoopMalwareScanner` with ClamAV / cloud scan service.
3. **RazorpayX Payouts:** Real HTTP client + payout webhook signature endpoint.
4. **Notifications:** Production FCM HTTP v1, DLT transactional SMS, and transactional email adapters.
5. **Secrets & Env:** Unique strong production secrets for `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `ADMIN_JWT_SECRET`, `OTP_HASH_SECRET`, `DATA_ENCRYPTION_KEY`, `GOOGLE_MAPS_SERVER_KEY`, `RAZORPAY_*`, `R2_*`, `FCM_SERVICE_ACCOUNT_JSON`, `SENTRY_DSN`, explicit `TRUST_PROXY`.

### C. Live Verification & Evidence Gates (Must Record Signed Results)

- [ ] Run `npm run db:indexes` and `npm run db:indexes:verify` (`v1`–`v18`) on staging/production MongoDB replica set.
- [ ] Run full CI `integration` + `e2e` suites (including `capacity.test.ts`, `wallet-holds.test.ts`, `bookings.test.ts`, `bullmq.test.ts`, `socket-server.test.ts`, `socket-redis-adapter.test.ts`, `server.e2e.test.ts`).
- [ ] Run `npm audit --omit=dev --audit-level=high`, Gitleaks secret scan, CodeQL/SAST, and Trivy Docker image scan (`H07` / `I07`).
- [ ] Execute staging backup + PITR restore drill with H03 reconciliation output (`docs/backup-restore-runbook.md`).
- [ ] Execute k6 API load (`I02`), Socket.IO 10k (`I03`), and 2h soak/burst (`I05`) runs (`load-tests/README.md`).
- [ ] Execute 5 staging chaos drills (`docs/failure-injection-runbook.md`).
- [ ] Rehearse production Docker canary deploy & rollback (`docs/deployment-pipeline.md`).
- [ ] Complete Surat legal, Bike legality, insurance, DLT, support, and 24x7 SOS sign-offs (`docs/city-launch-readiness.md`).

## 3. Go-Live Sign-Off Table

| Role                            | Name  | Decision  | Date (UTC) |
| ------------------------------- | ----- | --------- | ---------- |
| Engineering Lead                | _TBD_ | _PENDING_ | _TBD_      |
| Security / SRE Lead             | _TBD_ | _PENDING_ | _TBD_      |
| Finance / Reconciliation Lead   | _TBD_ | _PENDING_ | _TBD_      |
| Product / Legal / City Ops Lead | _TBD_ | _PENDING_ | _TBD_      |
