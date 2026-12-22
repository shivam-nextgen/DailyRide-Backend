import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

/**
 * Daily Ride Soak & Burst Test (I05)
 * Aligned to docs/performance-profile.md (I01):
 * - Soak scenario: steady traffic for 2 hours to detect memory leaks, queue buildup, or latency drift.
 * - Burst scenario: short 2x traffic spike (morning commute surge) verifying clean recovery.
 *
 * Example smoke run:
 *   k6 run -e BASE_URL=https://staging.example.com -e SOAK_DURATION=2m -e SOAK_VUS=50 -e BURST_VUS=100 load-tests/soak-burst.k6.js
 */

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const API_PREFIX = __ENV.API_PREFIX || '/api/v1';
const SOAK_VUS = Number(__ENV.SOAK_VUS || 500);
const SOAK_DURATION = __ENV.SOAK_DURATION || '2h';
const BURST_VUS = Number(__ENV.BURST_VUS || 1000);
const PASSENGER_TOKEN = __ENV.PASSENGER_TOKEN || '';

const latency = new Trend('dailyride_soak_latency_ms', true);
const errors5xx = new Rate('dailyride_soak_5xx_rate');

export const options = {
  scenarios: {
    steady_soak: {
      executor: 'constant-vus',
      vus: SOAK_VUS,
      duration: SOAK_DURATION,
      exec: 'runTraffic',
    },
    commute_burst: {
      executor: 'ramping-vus',
      startTime: __ENV.BURST_START || '30m',
      startVUs: 0,
      stages: [
        { duration: '1m', target: BURST_VUS },
        { duration: '5m', target: BURST_VUS },
        { duration: '2m', target: 0 },
      ],
      exec: 'runTraffic',
    },
  },
  thresholds: {
    dailyride_soak_5xx_rate: ['rate<0.001'],
    dailyride_soak_latency_ms: ['p(95)<250', 'p(99)<600'],
  },
};

export function runTraffic() {
  const headers = { 'Content-Type': 'application/json' };
  if (PASSENGER_TOKEN) {
    headers['Authorization'] = `Bearer ${PASSENGER_TOKEN}`;
  }

  const res =
    Math.random() < 0.7
      ? http.get(`${BASE_URL}${API_PREFIX}/bookings?page=1&limit=20`, { headers })
      : http.get(`${BASE_URL}/health/ready`);

  latency.add(res.timings.duration);
  errors5xx.add(res.status >= 500);
  check(res, { 'not 5xx': (r) => r.status < 500 });
  sleep(1);
}
