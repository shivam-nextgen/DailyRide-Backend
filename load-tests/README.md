# Daily Ride Load & Concurrency Test Harness (Phase I)

> **Execution status:** Scripts authored. **Live 10,000-VU execution results are PENDING** (cannot be executed inside the offline sandbox — run against a dedicated staging environment matching production topology).

## Running `I02` (k6 API Load Test)

```bash
# Smoke test (50 VUs)
k6 run -e BASE_URL=https://staging.example.com -e PEAK_VUS=50 -e PASSENGER_TOKEN="$TOKEN" -e SAMPLE_RIDE_ID="$RIDE_ID" -e SAMPLE_BOOKING_ID="$BOOKING_ID" load-tests/api-load.k6.js

# Full target ramp (10,000 VUs — run from distributed k6 load generators)
k6 run -e BASE_URL=https://staging.example.com -e PEAK_VUS=10000 -e PASSENGER_TOKEN="$TOKEN" -e SAMPLE_RIDE_ID="$RIDE_ID" -e SAMPLE_BOOKING_ID="$BOOKING_ID" --summary-export=load-tests/results-i02.json load-tests/api-load.k6.js
```

## Recorded Results Template (`I02`)

| Run Date  | Peak VUs | Sustained RPS | Read p50 / p95 / p99 | Write p95 / p99 | Error Rate | 5xx Rate | Saturation Notes |
| --------- | -------- | ------------- | -------------------- | --------------- | ---------- | -------- | ---------------- |
| _PENDING_ | 10,000   | _TBD_         | _TBD_                | _TBD_           | _TBD_      | _TBD_    | _TBD_            |

## Running `I03` (Socket.IO Load & Fan-Out Test)

```bash
# Smoke test (50 sockets, 10 active rides)
TARGET_URL=https://staging.example.com TOTAL_SOCKETS=50 ACTIVE_RIDES=10 DURATION_SECONDS=30 DRIVER_TOKENS="$D_TOKENS" PASSENGER_TOKENS="$P_TOKENS" npx tsx load-tests/socket-load.ts

# Target scale (10,000 sockets — run across distributed load-gen instances with tuned ulimit -n)
TARGET_URL=https://staging.example.com TOTAL_SOCKETS=2500 ACTIVE_RIDES=625 DURATION_SECONDS=300 DRIVER_TOKENS="$D_TOKENS" PASSENGER_TOKENS="$P_TOKENS" npx tsx load-tests/socket-load.ts
```

## Recorded Results Template (`I03`)

| Run Date  | Total Sockets | Active Rides | Emits / s | Fan-out p50 / p95 / p99 | Reconnects | Connect Errors | Redis CPU / Mem |
| --------- | ------------- | ------------ | --------- | ----------------------- | ---------- | -------------- | --------------- |
| _PENDING_ | 10,000        | 2,500        | _TBD_     | _TBD_                   | _TBD_      | _TBD_          | _TBD_           |

## Running `I05` (Soak & Burst Test)

```bash
# 2-hour soak + 2x commute burst against staging
k6 run -e BASE_URL=https://staging.example.com -e SOAK_VUS=500 -e SOAK_DURATION=2h -e BURST_VUS=1000 -e PASSENGER_TOKEN="$TOKEN" --summary-export=load-tests/results-i05.json load-tests/soak-burst.k6.js
```

Verify post-run: heap RSS drift < 10%, MongoDB connections stable, BullMQ waiting/DLQ counts flat, p95 latency during final 15 min matches first 15 min.

| Run Date  | Soak Duration | Soak / Burst VUs | RSS Start / End | p95 First / Last 15m | Max Queue Depth | 5xx Rate |
| --------- | ------------- | ---------------- | --------------- | -------------------- | --------------- | -------- |
| _PENDING_ | 2h            | 500 / 1,000      | _TBD_           | _TBD_                | _TBD_           | _TBD_    |
