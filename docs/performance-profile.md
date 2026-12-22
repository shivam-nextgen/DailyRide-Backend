# Daily Ride Baseline Performance Profile & Load Assumptions (I01)

> **Purpose:** Define realistic traffic, concurrency, fan-out, and SLO assumptions BEFORE executing k6 API load tests (`I02`), Socket.IO load tests (`I03`), concurrency tests (`I04`), and soak/burst tests (`I05`). These are **design/test targets**, not measured capacity guarantees.

## 1. Scale & City Concentration Assumptions

| Dimension                                          | Launch (Surat First)                   | Scale Target (All-India)                                               |
| -------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------- |
| Registered users                                   | 50,000                                 | 1,000,000                                                              |
| Peak concurrent sessions (morning/evening commute) | 1,500                                  | 10,000                                                                 |
| Active rides simultaneously in-flight at peak      | 300                                    | 2,500                                                                  |
| Active drivers emitting GPS updates at peak        | 300                                    | 2,500                                                                  |
| Avg passengers subscribed per active ride room     | 2.0                                    | 2.5                                                                    |
| City concentration (peak)                          | 100% Surat                             | Top 3 cities = 60% of peak traffic (hot-shard test case: 1 city = 35%) |
| Vehicle mix                                        | 65% Bike (1 seat), 35% Car (3–4 seats) | 60% Bike, 40% Car                                                      |

## 2. Peak API Traffic Mix (Target: 10,000 Concurrent Sessions)

Estimated average sustained peak request rate: **~1,200 RPS** (burst target: **2,400 RPS** for 10 min).

| Endpoint Group                                                       | Share | Est. Peak RPS | Hot Dependencies                                                         | Notes                             |
| -------------------------------------------------------------------- | ----- | ------------- | ------------------------------------------------------------------------ | --------------------------------- |
| `POST /rides/search`                                                 | 30%   | 360 RPS       | MongoDB `2dsphere` + `cityId_status_departureAt` + batched capacity bins | Read-heavy, zero N+1              |
| `GET /bookings`, `GET /bookings/:id`, `GET /driver/rides`            | 20%   | 240 RPS       | MongoDB indexed `.lean()` reads                                          | Polling / app foreground          |
| `POST /bookings/quote`                                               | 12%   | 144 RPS       | MongoDB ride/config reads + ephemeral quote write (5m TTL)               | Must stay fast under peak         |
| `GET /maps/*` (autocomplete/geocode)                                 | 12%   | 144 RPS       | Redis cache-aside + Maps API breaker/quota                               | Target >= 80% cache hit rate      |
| `GET /bookings/:id/tracking`                                         | 10%   | 120 RPS       | Redis `ride:<id>:loc` hot read                                           | Fallback / reconnect snapshot     |
| `POST /bookings`, `PUT .../accept`, `PUT .../cancel`, `PUT .../drop` | 8%    | 96 RPS        | MongoDB replica-set tx (capacity bins + wallet hold)                     | Highest contention path           |
| `POST /wallet/topup/*`, `POST /payments/webhook`                     | 4%    | 48 RPS        | Razorpay + MongoDB tx + outbox                                           | Idempotent financial path         |
| Auth / Profile / Reviews / Support / SOS                             | 4%    | 48 RPS        | Redis rate limits + MongoDB                                              | Low steady volume; burst-test OTP |

## 3. Realtime Socket.IO Load & Fan-Out Profile (`I03`)

- **Concurrent connected sockets:** **10,000** (7,500 passengers + 2,500 active drivers; max 5 per user).
- **Driver location emit rate:** 1 event every **3 seconds** per active ride (client-side), server throttle enforces **>= 1 s** (`G03`), DB trail sample persisted every **30 s** (`G05`).
- **Inbound ingestion rate:** `2,500 / 3 s ≈ 833 location events/sec` (burst: `2,500 events/sec` on reconnect storm).
- **Outbound fan-out rate:** `833 * 2.5 avg subscribers ≈ 2,083 emits/sec` across Redis adapter pub/sub.
- **MongoDB write amplification control:**
  - Hot state -> Redis `SETEX ride:<id>:loc 120` (~833/s max).
  - Historical trail -> `rideTrackingPoints` every 30s (`2,500 / 30 s ≈ 83 writes/sec`, 30-day TTL).
  - Ride ownership cache -> 10s in-memory TTL (`G03`) avoids hammering MongoDB on every GPS ping.

## 4. Target Service Level Objectives (SLOs)

| Metric                                                          | Target             | Hard Fail Gate (`I02`/`I03`) |
| --------------------------------------------------------------- | ------------------ | ---------------------------- |
| Read endpoints (`search`, `bookings`, `tracking`) p95           | <= 200 ms          | > 400 ms                     |
| Read endpoints p99                                              | <= 500 ms          | > 1,000 ms                   |
| Transactional writes (`quote`, `booking`, `accept`, `drop`) p95 | <= 400 ms          | > 800 ms                     |
| Socket location delivery latency (emit -> fan-out) p95          | <= 250 ms          | > 750 ms                     |
| HTTP 5xx error rate                                             | < 0.1%             | >= 1.0%                      |
| Oversold seats / duplicate ledger entries (`I04`)               | **0**              | **> 0 (blocker)**            |
| Memory growth over 2-hour soak (`I05`)                          | Flat / < 10% drift | Monotonic upward leak        |
| BullMQ DLQ jobs under nominal load                              | 0                  | Unbounded growth             |

## 5. Key Assumptions & Risks to Measure First

1. **Same-city hotspot:** Surat morning rush (08:00–10:00 IST) clusters bookings onto a small set of corridors (Vesu -> Varachha / Hazira / Adajan); verify `rides.cityId_status_departureAt` and `rideCapacitySegments` transaction retry rate under contention.
2. **Write conflicts on final seat:** Expect occasional MongoDB `TransientTransactionError` on competing final-seat bookings; verify retry/backoff and exact zero-oversell in `I04`.
3. **Redis single-thread headroom:** Separate cache/realtime pub-sub vs BullMQ workloads before scaling past 10k concurrent sockets.
4. **Maps quota protection:** Without high Redis cache hit rates (>= 80%), autocomplete bursts can exhaust daily Google Maps quota (`MAPS_DAILY_LIMIT`).
