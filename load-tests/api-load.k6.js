import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

/**
 * Daily Ride k6 API Load Test (I02)
 * Aligned to docs/performance-profile.md (I01):
 * - Ramps up to PEAK_VUS (default 10000 for staging load-gen; override for smoke runs).
 * - Exercises search, booking reads, tracking fallback, quotes, maps, and health.
 *
 * Example smoke run:
 *   k6 run -e BASE_URL=http://127.0.0.1:3000 -e PEAK_VUS=50 -e PASSENGER_TOKEN=<jwt> load-tests/api-load.k6.js
 */

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const API_PREFIX = __ENV.API_PREFIX || '/api/v1';
const PEAK_VUS = Number(__ENV.PEAK_VUS || 10000);
const PASSENGER_TOKEN = __ENV.PASSENGER_TOKEN || '';
const SAMPLE_CITY_CODE = __ENV.CITY_CODE || 'SURAT';
const SAMPLE_BOOKING_ID = __ENV.SAMPLE_BOOKING_ID || '';

const readLatency = new Trend('dailyride_read_latency_ms', true);
const writeLatency = new Trend('dailyride_write_latency_ms', true);
const serverErrors = new Rate('dailyride_5xx_rate');

export const options = {
  stages: [
    { duration: '2m', target: Math.max(10, Math.round(PEAK_VUS * 0.1)) },
    { duration: '5m', target: Math.max(20, Math.round(PEAK_VUS * 0.5)) },
    { duration: '5m', target: PEAK_VUS },
    { duration: '10m', target: PEAK_VUS },
    { duration: '3m', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    dailyride_5xx_rate: ['rate<0.001'],
    dailyride_read_latency_ms: ['p(50)<80', 'p(95)<200', 'p(99)<500'],
    dailyride_write_latency_ms: ['p(95)<400', 'p(99)<1000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function authHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (PASSENGER_TOKEN) {
    headers['Authorization'] = `Bearer ${PASSENGER_TOKEN}`;
  }
  return headers;
}

function record(res, trend) {
  trend.add(res.timings.duration);
  serverErrors.add(res.status >= 500);
}

export default function () {
  const roll = Math.random();
  const headers = authHeaders();

  if (roll < 0.3) {
    // 30% — POST /rides/search (Surat corridor)
    const payload = JSON.stringify({
      city_code: SAMPLE_CITY_CODE,
      pickup: { lat: 21.1418, lng: 72.7709 },
      drop: { lat: 21.2021, lng: 72.8397 },
      departure_from: new Date(Date.now() + 15 * 60_000).toISOString(),
      departure_to: new Date(Date.now() + 180 * 60_000).toISOString(),
      seats: 1,
      page: 1,
      limit: 20,
    });
    const res = http.post(`${BASE_URL}${API_PREFIX}/rides/search`, payload, { headers });
    record(res, readLatency);
    check(res, { 'search not 5xx': (r) => r.status < 500 });
  } else if (roll < 0.5) {
    // 20% — GET /bookings
    const res = http.get(`${BASE_URL}${API_PREFIX}/bookings?page=1&limit=20`, { headers });
    record(res, readLatency);
    check(res, { 'bookings list not 5xx': (r) => r.status < 500 });
  } else if (roll < 0.62) {
    // 12% — GET /maps/autocomplete (Redis cache-aside path)
    const res = http.get(`${BASE_URL}${API_PREFIX}/maps/autocomplete?q=Athwa+Gate+Surat`, {
      headers,
    });
    record(res, readLatency);
    check(res, { 'maps not 5xx': (r) => r.status < 500 });
  } else if (roll < 0.72 && SAMPLE_BOOKING_ID) {
    // 10% — GET /bookings/:id/tracking (Redis hot location read)
    const res = http.get(`${BASE_URL}${API_PREFIX}/bookings/${SAMPLE_BOOKING_ID}/tracking`, {
      headers,
    });
    record(res, readLatency);
    check(res, { 'tracking not 5xx': (r) => r.status < 500 });
  } else if (roll < 0.84) {
    // 12% — POST /bookings/quote (synthetic write path probe; expects 401/404/422 without real IDs)
    const payload = JSON.stringify({
      ride_id: __ENV.SAMPLE_RIDE_ID || '507f1f77bcf86cd799439011',
      pickup: { address: 'Vesu, Surat', lat: 21.1418, lng: 72.7709 },
      drop: { address: 'Athwa Gate, Surat', lat: 21.1869, lng: 72.8117 },
      seats: 1,
    });
    const res = http.post(`${BASE_URL}${API_PREFIX}/bookings/quote`, payload, { headers });
    record(res, writeLatency);
    check(res, { 'quote not 5xx': (r) => r.status < 500 });
  } else {
    // Remaining — liveness/readiness checks
    const res = http.get(`${BASE_URL}/health/ready`);
    record(res, readLatency);
    check(res, { 'ready 200': (r) => r.status === 200 });
  }

  sleep(Math.random() * 2 + 1);
}
