# Daily Ride Production Deployment Pipeline & Rollback Runbook (I07)

> **Status:** Multi-stage `Dockerfile` and `.dockerignore` authored. **Live Docker build, Trivy scan, staging deploy, and rollback rehearsal are PENDING** (no Docker daemon in sandbox).

## 1. Immutable Image Build & Tagging

- Build once per Git commit SHA (`dailyride-backend:<git-sha>`), NEVER rebuild separately for staging vs production.
- Multi-stage `Dockerfile`: `node:24-alpine`, non-root `USER node`, `npm ci --omit=dev` runtime layer, built-in `/health` `HEALTHCHECK`.
- Scan image before promotion:

```bash
docker build -t dailyride-backend:$GIT_SHA .
trivy image --exit-code 1 --severity HIGH,CRITICAL dailyride-backend:$GIT_SHA
```

## 2. Deployment & Canary/Rolling Strategy

1. **Pre-deploy gate:** CI `gate` (`quality` + `integration` + `security`) green on commit SHA.
2. **Database indexes:** Run `npm run db:indexes` (forward-only, idempotent `v1`–`v18`) against target MongoDB replica set BEFORE shifting traffic. Verify with `npm run db:indexes:verify`.
3. **Staging deploy + smoke tests:**
   - `GET /health` -> `200 { status: 'up' }`
   - `GET /health/ready` -> `200 { mongodb: 'up', redis: 'up' }`
   - Verify `POST /api/v1/auth/send-otp` validation envelope (422) and `GET /api/v1/bookings` auth rejection (401).
4. **Production canary rollout:**
   - Shift **10%** traffic for 15 minutes; watch `high_5xx_rate`, p95 latency, `settlement_exception_detected`, `dlq_growth`.
   - Advance **50%** -> **100%** rolling update with `maxUnavailable: 0`.
5. **Instant rollback procedure:**
   - Redeploy previous immutable image tag (`dailyride-backend:<prev-sha>`).
   - Because schema/index migrations are backward-compatible and additive, rollback does NOT require destructive DB down-migrations.
   - Re-run `/health/ready` + smoke test checks.

## 3. Rollback Rehearsal Evidence

| Date (UTC) | Environment | From SHA -> To SHA | Rollback Duration | Smoke Tests | Signed Off By |
| ---------- | ----------- | ------------------ | ----------------- | ----------- | ------------- |
| _PENDING_  | staging     | _TBD_              | _TBD_             | _TBD_       | _TBD_         |
