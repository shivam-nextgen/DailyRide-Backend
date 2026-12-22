# Daily Ride Observability Runbook (H05)

## 1. Structured Logging

- Logger: `src/config/logger.ts` (Pino JSON with automatic `requestId` mixin and secret/PII redaction).
- Access logs: `src/middlewares/http-logger.ts` (excludes `/health` and `/health/ready`, strips query strings, never logs bodies/headers).

## 2. Core Dashboards

1. **API Golden Signals**: RPS, error rate (`dailyride_http_requests_total` by `statusClass`), p50/p95/p99 latency, MongoDB/Redis readiness.
2. **Marketplace Funnel**: `dailyride_bookings_created_total` (`instant` vs `approval`), `dailyride_bookings_cancelled_total` (`passenger` / `driver` / `admin`), `dailyride_wallet_holds_failed_total`.
3. **Financial & Safety Integrity**: `dailyride_payments_captured_total`, `dailyride_settlement_exceptions_total`, `dailyride_reconciliation_discrepancies_total`, `dailyride_sos_triggered_total`.
4. **Realtime & Queues**: `dailyride_socket_connections_active`, `dailyride_bullmq_dlq_total`.

## 3. Alert Rules (`src/observability/alerts.ts`)

| Alert ID                        | Severity | Condition                               | Action                                           |
| ------------------------------- | -------- | --------------------------------------- | ------------------------------------------------ |
| `high_5xx_rate`                 | critical | 5xx / total >= 2% over 5m (min 100 req) | Page on-call backend engineer                    |
| `settlement_exception_detected` | critical | delta > 0                               | Finance & ops review immediately                 |
| `reconciliation_discrepancy`    | critical | delta > 0                               | Freeze payouts if wallet mismatch; investigate   |
| `sos_alert_triggered`           | critical | delta > 0                               | Route immediately to safety operations desk      |
| `dlq_growth`                    | warning  | >= 5 DLQ jobs in 5m                     | Inspect failing worker queue and provider health |
| `high_socket_saturation`        | warning  | active sockets >= 80% of instance limit | Autoscale API/realtime pods                      |

## 4. Error Tracking (Sentry Seam)

- Configure `SENTRY_DSN` in production.
- Use `createErrorReporter` (`src/observability/sentry.ts`) which strips sensitive tag keys before forwarding to the configured transport.
