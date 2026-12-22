export type AlertSeverity = 'warning' | 'critical';

export interface AlertRule {
  readonly id: string;
  readonly severity: AlertSeverity;
  readonly summary: string;
  readonly thresholdDescription: string;
}

export const ALERT_RULES: readonly AlertRule[] = [
  {
    id: 'high_5xx_rate',
    severity: 'critical',
    summary: 'HTTP 5xx error ratio exceeded threshold',
    thresholdDescription: '5xx / total >= 2% over 5 minutes (min 100 requests)',
  },
  {
    id: 'settlement_exception_detected',
    severity: 'critical',
    summary: 'One or more bookings entered settlement_exception (above-hold fare)',
    thresholdDescription: 'delta > 0',
  },
  {
    id: 'reconciliation_discrepancy',
    severity: 'critical',
    summary: 'Financial or capacity reconciliation discrepancy detected',
    thresholdDescription: 'delta > 0',
  },
  {
    id: 'sos_alert_triggered',
    severity: 'critical',
    summary: 'Emergency SOS alert triggered',
    thresholdDescription: 'delta > 0',
  },
  {
    id: 'dlq_growth',
    severity: 'warning',
    summary: 'BullMQ dead-letter queue received failed jobs',
    thresholdDescription: 'delta >= 5 in 5 minutes',
  },
  {
    id: 'high_socket_saturation',
    severity: 'warning',
    summary: 'Socket.IO connection count nearing instance capacity limit',
    thresholdDescription: 'active >= 80% of maxConnections (8,000 / 10,000)',
  },
] as const;

export interface AlertEvaluationSnapshot {
  httpTotal5m: number;
  http5xx5m: number;
  settlementExceptionsDelta: number;
  reconciliationDiscrepanciesDelta: number;
  sosTriggeredDelta: number;
  dlqDelta5m: number;
  activeSockets: number;
  maxSockets?: number;
}

export interface FiringAlert {
  id: string;
  severity: AlertSeverity;
  summary: string;
  value: number;
}

export function evaluateAlertRules(snapshot: AlertEvaluationSnapshot): FiringAlert[] {
  const firing: FiringAlert[] = [];
  const maxSockets = snapshot.maxSockets ?? 10_000;

  if (snapshot.httpTotal5m >= 100) {
    const ratio = snapshot.http5xx5m / snapshot.httpTotal5m;
    if (ratio >= 0.02) {
      firing.push({
        id: 'high_5xx_rate',
        severity: 'critical',
        summary: 'HTTP 5xx error ratio exceeded threshold',
        value: Math.round(ratio * 10_000) / 100,
      });
    }
  }
  if (snapshot.settlementExceptionsDelta > 0) {
    firing.push({
      id: 'settlement_exception_detected',
      severity: 'critical',
      summary: 'One or more bookings entered settlement_exception (above-hold fare)',
      value: snapshot.settlementExceptionsDelta,
    });
  }
  if (snapshot.reconciliationDiscrepanciesDelta > 0) {
    firing.push({
      id: 'reconciliation_discrepancy',
      severity: 'critical',
      summary: 'Financial or capacity reconciliation discrepancy detected',
      value: snapshot.reconciliationDiscrepanciesDelta,
    });
  }
  if (snapshot.sosTriggeredDelta > 0) {
    firing.push({
      id: 'sos_alert_triggered',
      severity: 'critical',
      summary: 'Emergency SOS alert triggered',
      value: snapshot.sosTriggeredDelta,
    });
  }
  if (snapshot.dlqDelta5m >= 5) {
    firing.push({
      id: 'dlq_growth',
      severity: 'warning',
      summary: 'BullMQ dead-letter queue received failed jobs',
      value: snapshot.dlqDelta5m,
    });
  }
  if (maxSockets > 0 && snapshot.activeSockets / maxSockets >= 0.8) {
    firing.push({
      id: 'high_socket_saturation',
      severity: 'warning',
      summary: 'Socket.IO connection count nearing instance capacity limit',
      value: snapshot.activeSockets,
    });
  }

  return firing;
}
