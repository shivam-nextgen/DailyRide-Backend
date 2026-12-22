import pino from 'pino';
import {
  ALERT_RULES,
  createErrorReporter,
  createMetricsRegistry,
  createNoopErrorReporter,
  evaluateAlertRules,
} from '../../../src/observability/index.js';

describe('Observability: metrics, Sentry seam & alerts (H05)', () => {
  it('emits business metrics in Prometheus format and forbids high-cardinality/PII labels', () => {
    const metrics = createMetricsRegistry();
    metrics.httpRequestsTotal.inc({ method: 'POST', statusClass: '2xx' }, 12);
    metrics.bookingsCreatedTotal.inc({ mode: 'instant' }, 3);
    metrics.bookingsCreatedTotal.inc({ mode: 'approval' }, 2);
    metrics.paymentsCapturedTotal.inc(undefined, 4);
    metrics.settlementExceptionsTotal.inc();
    metrics.sosTriggeredTotal.inc();
    metrics.reconciliationDiscrepanciesTotal.inc({ domain: 'wallet_ledger' });
    metrics.bullmqDlqTotal.inc({ queue: 'outbox-dispatch' }, 2);
    metrics.socketConnectionsActive.set(420);

    expect(metrics.bookingsCreatedTotal.total()).toBe(5);
    expect(metrics.socketConnectionsActive.get()).toBe(420);

    const text = metrics.toPrometheusText();
    expect(text).toContain('dailyride_bookings_created_total{mode="instant"} 3');
    expect(text).toContain('dailyride_payments_captured_total 4');
    expect(text).toContain('dailyride_sos_triggered_total 1');
    expect(text).toContain('dailyride_socket_connections_active 420');

    expect(() => metrics.bookingsCreatedTotal.inc({ userId: 'u-123' })).toThrow(/forbidden/);
    expect(() => metrics.httpRequestsTotal.inc({ mobile: '+919999999999' })).toThrow(/forbidden/);
  });

  it('scrubs sensitive tags in error reporter and disables cleanly without DSN', () => {
    expect(createNoopErrorReporter().enabled).toBe(false);

    const captured: unknown[] = [];
    const reporter = createErrorReporter({
      dsn: 'https://public@sentry.example/1',
      environment: 'production',
      logger: pino({ level: 'silent' }),
      transport: (event) => captured.push(event),
    });
    expect(reporter.enabled).toBe(true);
    reporter.captureException(new Error('DB timeout'), {
      requestId: 'req-99',
      area: 'bookings',
      tags: { token: 'secret-jwt', route: '/bookings' },
    });

    const json = JSON.stringify(captured);
    expect(json).toContain('req-99');
    expect(json).toContain('/bookings');
    expect(json).not.toContain('secret-jwt');
    expect(json).toContain('[REDACTED]');
  });

  it('evaluates critical and warning alert rules accurately', () => {
    expect(ALERT_RULES.length).toBeGreaterThanOrEqual(6);

    expect(
      evaluateAlertRules({
        httpTotal5m: 500,
        http5xx5m: 2,
        settlementExceptionsDelta: 0,
        reconciliationDiscrepanciesDelta: 0,
        sosTriggeredDelta: 0,
        dlqDelta5m: 1,
        activeSockets: 1_000,
      }),
    ).toEqual([]);

    const firing = evaluateAlertRules({
      httpTotal5m: 200,
      http5xx5m: 10,
      settlementExceptionsDelta: 1,
      reconciliationDiscrepanciesDelta: 2,
      sosTriggeredDelta: 1,
      dlqDelta5m: 6,
      activeSockets: 8_500,
    });
    const ids = new Set(firing.map((a) => a.id));
    expect(ids).toEqual(
      new Set([
        'high_5xx_rate',
        'settlement_exception_detected',
        'reconciliation_discrepancy',
        'sos_alert_triggered',
        'dlq_growth',
        'high_socket_saturation',
      ]),
    );
  });
});
