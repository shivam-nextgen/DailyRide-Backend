/**
 * Daily Ride Socket.IO Load Test Harness (I03)
 * Aligned to docs/performance-profile.md (I01):
 * - Target: 10,000 concurrent sockets on `/rides` (distributed across multiple load-gen workers).
 * - Driver GPS interval: 3,000 ms (server throttle >= 1,000 ms, DB trail sample every 30 s).
 * - Measures connect latency, fan-out delivery latency p50/p95/p99, errors, and reconnects.
 *
 * Example smoke run:
 *   TARGET_URL=http://127.0.0.1:3000 TOTAL_SOCKETS=50 ACTIVE_RIDES=10 DURATION_SECONDS=30 \
 *     npx tsx load-tests/socket-load.ts
 *
 * Provide JWT tokens via DRIVER_TOKENS / PASSENGER_TOKENS env vars (comma-separated) or a
 * staging-only token provider endpoint. Never hardcode tokens here.
 */

import { io, type Socket } from 'socket.io-client';

const TARGET_URL = process.env.TARGET_URL ?? 'http://127.0.0.1:3000';
const NAMESPACE = process.env.SOCKET_NAMESPACE ?? '/rides';
const TOTAL_SOCKETS = Math.max(1, Number(process.env.TOTAL_SOCKETS ?? 100));
const ACTIVE_RIDES = Math.max(1, Number(process.env.ACTIVE_RIDES ?? 20));
const GPS_INTERVAL_MS = Math.max(1_000, Number(process.env.GPS_INTERVAL_MS ?? 3_000));
const DURATION_SECONDS = Math.max(10, Number(process.env.DURATION_SECONDS ?? 60));
const DRIVER_TOKENS = (process.env.DRIVER_TOKENS ?? '').split(',').filter(Boolean);
const PASSENGER_TOKENS = (process.env.PASSENGER_TOKENS ?? '').split(',').filter(Boolean);

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function main(): Promise<void> {
  const sockets: Socket[] = [];
  const timers: NodeJS.Timeout[] = [];
  const connectLatenciesMs: number[] = [];
  const fanoutLatenciesMs: number[] = [];
  let connectErrors = 0;
  let reconnects = 0;
  let emitsSent = 0;
  let eventsReceived = 0;

  const driverCount = Math.min(ACTIVE_RIDES, TOTAL_SOCKETS);
  const fullUrl = `${TARGET_URL}${NAMESPACE}`;

  for (let i = 0; i < TOTAL_SOCKETS; i += 1) {
    const isDriver = i < driverCount;
    const pool = isDriver ? DRIVER_TOKENS : PASSENGER_TOKENS;
    const token = pool.length > 0 ? (pool[i % pool.length] ?? '') : '';
    const rideIndex = i % ACTIVE_RIDES;
    const rideId = `ride-load-${String(rideIndex)}`;

    const startedAt = Date.now();
    const socket = io(fullUrl, {
      transports: ['websocket'],
      auth: { token },
      reconnection: true,
      reconnectionAttempts: 5,
      timeout: 10_000,
    });

    socket.on('connect', () => {
      connectLatenciesMs.push(Date.now() - startedAt);
      if (isDriver) {
        const timer = setInterval(() => {
          const ts = Date.now();
          socket.emit('driver:location', {
            rideId,
            lat: 21.17 + (Math.random() - 0.5) * 0.02,
            lng: 72.83 + (Math.random() - 0.5) * 0.02,
            speed: 8.5,
            bearing: 90,
            ts,
          });
          emitsSent += 1;
        }, GPS_INTERVAL_MS);
        timers.push(timer);
      } else {
        socket.emit('ride:join', { rideId });
      }
    });

    socket.on('ride:location', (payload: { ts?: number }) => {
      eventsReceived += 1;
      if (typeof payload.ts === 'number') {
        fanoutLatenciesMs.push(Math.max(0, Date.now() - payload.ts));
      }
    });

    socket.on('connect_error', () => {
      connectErrors += 1;
    });

    socket.io.on('reconnect', () => {
      reconnects += 1;
    });

    sockets.push(socket);
  }

  await new Promise((resolve) => setTimeout(resolve, DURATION_SECONDS * 1_000));

  for (const timer of timers) clearInterval(timer);
  for (const socket of sockets) socket.disconnect();

  connectLatenciesMs.sort((a, b) => a - b);
  fanoutLatenciesMs.sort((a, b) => a - b);

  console.info(
    JSON.stringify(
      {
        target: fullUrl,
        totalSockets: TOTAL_SOCKETS,
        activeRides: ACTIVE_RIDES,
        durationSeconds: DURATION_SECONDS,
        emitsSent,
        eventsReceived,
        connectErrors,
        reconnects,
        connectLatencyMs: {
          p50: percentile(connectLatenciesMs, 50),
          p95: percentile(connectLatenciesMs, 95),
          p99: percentile(connectLatenciesMs, 99),
        },
        fanoutLatencyMs: {
          p50: percentile(fanoutLatenciesMs, 50),
          p95: percentile(fanoutLatenciesMs, 95),
          p99: percentile(fanoutLatenciesMs, 99),
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err: unknown) => {
  console.error('Socket load test crashed', err);
  process.exit(1);
});
