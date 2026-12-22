export type MetricLabels = Readonly<Record<string, string>>;

interface SeriesEntry {
  labels: MetricLabels;
  value: number;
}

const MAX_SERIES_PER_METRIC = 100;
const FORBIDDEN_LABEL_KEYS = new Set([
  'userId',
  'driverId',
  'passengerId',
  'bookingId',
  'rideId',
  'mobile',
  'phone',
  'email',
  'ip',
  'token',
  'paymentId',
]);

function normalizeLabels(labels: MetricLabels | undefined): { key: string; labels: MetricLabels } {
  if (!labels) return { key: '', labels: {} };
  const sortedEntries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  for (const [k] of sortedEntries) {
    if (FORBIDDEN_LABEL_KEYS.has(k)) {
      throw new RangeError(`High-cardinality / sensitive metric label "${k}" is forbidden`);
    }
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of sortedEntries) {
    clean[k] = v.slice(0, 64);
  }
  return {
    key: sortedEntries.map(([k, v]) => `${k}=${JSON.stringify(v.slice(0, 64))}`).join(','),
    labels: clean,
  };
}

class CounterMetric {
  private readonly series = new Map<string, SeriesEntry>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels?: MetricLabels, by = 1): void {
    if (!Number.isFinite(by) || by < 0) return;
    const { key, labels: clean } = normalizeLabels(labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.value += by;
      return;
    }
    if (this.series.size >= MAX_SERIES_PER_METRIC) return;
    this.series.set(key, { labels: clean, value: by });
  }

  get(labels?: MetricLabels): number {
    const { key } = normalizeLabels(labels);
    return this.series.get(key)?.value ?? 0;
  }

  total(): number {
    let sum = 0;
    for (const entry of this.series.values()) sum += entry.value;
    return sum;
  }

  toPrometheusLines(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const entry of this.series.values()) {
      const pairs = Object.entries(entry.labels).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
      const labelBlock = pairs.length > 0 ? `{${pairs.join(',')}}` : '';
      lines.push(`${this.name}${labelBlock} ${String(entry.value)}`);
    }
    return lines;
  }
}

class GaugeMetric {
  private readonly series = new Map<string, SeriesEntry>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  set(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return;
    const { key, labels: clean } = normalizeLabels(labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.value = value;
      return;
    }
    if (this.series.size >= MAX_SERIES_PER_METRIC) return;
    this.series.set(key, { labels: clean, value });
  }

  get(labels?: MetricLabels): number {
    const { key } = normalizeLabels(labels);
    return this.series.get(key)?.value ?? 0;
  }

  toPrometheusLines(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const entry of this.series.values()) {
      const pairs = Object.entries(entry.labels).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
      const labelBlock = pairs.length > 0 ? `{${pairs.join(',')}}` : '';
      lines.push(`${this.name}${labelBlock} ${String(entry.value)}`);
    }
    return lines;
  }
}

export interface DailyRideMetrics {
  readonly httpRequestsTotal: CounterMetric;
  readonly bookingsCreatedTotal: CounterMetric;
  readonly bookingsCancelledTotal: CounterMetric;
  readonly walletHoldsFailedTotal: CounterMetric;
  readonly paymentsCapturedTotal: CounterMetric;
  readonly settlementExceptionsTotal: CounterMetric;
  readonly sosTriggeredTotal: CounterMetric;
  readonly reconciliationDiscrepanciesTotal: CounterMetric;
  readonly bullmqDlqTotal: CounterMetric;
  readonly socketConnectionsActive: GaugeMetric;
  toPrometheusText(): string;
}

/**
 * Creates a bounded-cardinality Prometheus-compatible metrics registry for Daily Ride's
 * operational and core business KPIs.
 */
export function createMetricsRegistry(): DailyRideMetrics {
  const httpRequestsTotal = new CounterMetric(
    'dailyride_http_requests_total',
    'Total HTTP requests grouped by method and status class',
  );
  const bookingsCreatedTotal = new CounterMetric(
    'dailyride_bookings_created_total',
    'Total bookings created grouped by booking mode',
  );
  const bookingsCancelledTotal = new CounterMetric(
    'dailyride_bookings_cancelled_total',
    'Total bookings cancelled grouped by actor',
  );
  const walletHoldsFailedTotal = new CounterMetric(
    'dailyride_wallet_holds_failed_total',
    'Total failed wallet hold attempts grouped by reason',
  );
  const paymentsCapturedTotal = new CounterMetric(
    'dailyride_payments_captured_total',
    'Total captured wallet top-up payments',
  );
  const settlementExceptionsTotal = new CounterMetric(
    'dailyride_settlement_exceptions_total',
    'Total bookings entering settlement_exception (above-hold fare)',
  );
  const sosTriggeredTotal = new CounterMetric(
    'dailyride_sos_triggered_total',
    'Total emergency SOS alerts triggered',
  );
  const reconciliationDiscrepanciesTotal = new CounterMetric(
    'dailyride_reconciliation_discrepancies_total',
    'Total reconciliation discrepancies detected grouped by domain',
  );
  const bullmqDlqTotal = new CounterMetric(
    'dailyride_bullmq_dlq_total',
    'Total BullMQ jobs routed to the dead-letter queue grouped by source queue',
  );
  const socketConnectionsActive = new GaugeMetric(
    'dailyride_socket_connections_active',
    'Current active Socket.IO connections on this instance',
  );

  const all = [
    httpRequestsTotal,
    bookingsCreatedTotal,
    bookingsCancelledTotal,
    walletHoldsFailedTotal,
    paymentsCapturedTotal,
    settlementExceptionsTotal,
    sosTriggeredTotal,
    reconciliationDiscrepanciesTotal,
    bullmqDlqTotal,
    socketConnectionsActive,
  ];

  return {
    httpRequestsTotal,
    bookingsCreatedTotal,
    bookingsCancelledTotal,
    walletHoldsFailedTotal,
    paymentsCapturedTotal,
    settlementExceptionsTotal,
    sosTriggeredTotal,
    reconciliationDiscrepanciesTotal,
    bullmqDlqTotal,
    socketConnectionsActive,
    toPrometheusText() {
      return `${all.flatMap((m) => m.toPrometheusLines()).join('\n')}\n`;
    },
  };
}
