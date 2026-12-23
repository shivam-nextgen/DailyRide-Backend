import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { documentedOperations } from './openapi-coverage.js';
import { loadOpenApiFile } from './openapi-lint.js';

/**
 * Daily Ride API Speed & Latency Report Tool
 *
 * Reads every documented route from `src/docs/openapi.yaml` (single source of truth),
 * calls safe read/probe endpoints against `TARGET_URL`, measures exact response times
 * (`avg`, `min`, `max`, `p50`, `p95`), flags slow endpoints (`> 500 ms`), and writes both
 * console output and `reports/api-speed-report.{md,json}`.
 *
 * Safety:
 * - Never sends destructive mutations (POST/PUT/PATCH/DELETE) by default.
 * - Never stores auth tokens in the generated report.
 * - Uses dummy ObjectId for parameterized paths unless overridden via env.
 *
 * Example:
 *   $env:TARGET_URL="https://dailyride-backend.onrender.com"
 *   $env:ADMIN_TOKEN="<admin-jwt>"
 *   $env:USER_TOKEN="<user-jwt>"
 *   $env:SAMPLES="3"
 *   npm run api:speed
 */

const TARGET_URL = (process.env.TARGET_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const API_PREFIX = `/${(process.env.API_PREFIX ?? 'api/v1').replace(/^\/+|\/+$/g, '')}`;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN?.trim() || '';
const USER_TOKEN = process.env.USER_TOKEN?.trim() || '';
const SAMPLES = Math.min(10, Math.max(1, Number(process.env.SAMPLES ?? 3)));
const TIMEOUT_MS = Math.min(30_000, Math.max(1_000, Number(process.env.TIMEOUT_MS ?? 10_000)));
const DUMMY_ID = process.env.SAMPLE_OBJECT_ID ?? '507f1f77bcf86cd799439011';
const INCLUDE_MUTATIONS = process.env.INCLUDE_MUTATIONS === 'true';

type SpeedRating = 'FAST' | 'OK' | 'SLOW' | 'ERROR';

interface RouteReportRow {
  method: string;
  path: string;
  scope: 'root' | 'api';
  status: number | string;
  samplesMs: number[];
  avgMs: number;
  minMs: number;
  maxMs: number;
  p95Ms: number;
  rating: SpeedRating;
  skippedReason?: string;
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx] ?? 0);
}

function rateLatency(avgMs: number, status: number | string): SpeedRating {
  if (typeof status !== 'number' || status >= 500 || status === 0) return 'ERROR';
  if (avgMs <= 200) return 'FAST';
  if (avgMs <= 500) return 'OK';
  return 'SLOW';
}

function resolveUrlPath(openApiPath: string): string {
  return openApiPath.replace(/\{[^}]+\}/g, DUMMY_ID);
}

function pickAuthHeader(openApiPath: string): Record<string, string> {
  if (openApiPath.startsWith('/health')) return {};
  if (openApiPath.startsWith('/admin/')) {
    return ADMIN_TOKEN ? { Authorization: `Bearer ${ADMIN_TOKEN}` } : {};
  }
  return USER_TOKEN ? { Authorization: `Bearer ${USER_TOKEN}` } : {};
}

async function measureOnce(
  url: string,
  method: string,
  headers: Record<string, string>,
): Promise<{ status: number | string; ms: number }> {
  const start = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.text().catch(() => '');
    return { status: res.status, ms: roundMs(performance.now() - start) };
  } catch (err) {
    const reason =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
        ? 'TIMEOUT'
        : 'NET_ERR';
    return { status: reason, ms: roundMs(performance.now() - start) };
  }
}

async function main(): Promise<void> {
  const ops = documentedOperations(loadOpenApiFile()).sort((a, b) =>
    `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`),
  );

  console.info(
    `\nMeasuring ${String(ops.length)} routes against ${TARGET_URL} (samples=${String(SAMPLES)}, includeMutations=${String(INCLUDE_MUTATIONS)})\n`,
  );

  const results: RouteReportRow[] = [];

  for (const op of ops) {
    const isRead = op.method === 'GET';
    if (!isRead && !INCLUDE_MUTATIONS) {
      results.push({
        method: op.method,
        path: op.path,
        scope: op.scope,
        status: 'SKIP',
        samplesMs: [],
        avgMs: 0,
        minMs: 0,
        maxMs: 0,
        p95Ms: 0,
        rating: 'OK',
        skippedReason: 'mutation (set INCLUDE_MUTATIONS=true to probe)',
      });
      continue;
    }

    const base = op.scope === 'root' ? TARGET_URL : `${TARGET_URL}${API_PREFIX}`;
    const url = `${base}${resolveUrlPath(op.path)}`;
    const headers = pickAuthHeader(op.path);

    const samplesMs: number[] = [];
    let lastStatus: number | string = 0;

    for (let i = 0; i < SAMPLES; i += 1) {
      const outcome = await measureOnce(url, op.method, headers);
      samplesMs.push(outcome.ms);
      lastStatus = outcome.status;
    }

    const avgMs = roundMs(samplesMs.reduce((sum, v) => sum + v, 0) / samplesMs.length);
    const minMs = roundMs(Math.min(...samplesMs));
    const maxMs = roundMs(Math.max(...samplesMs));
    const p95Ms = percentile(samplesMs, 95);

    results.push({
      method: op.method,
      path: op.path,
      scope: op.scope,
      status: lastStatus,
      samplesMs,
      avgMs,
      minMs,
      maxMs,
      p95Ms,
      rating: rateLatency(avgMs, lastStatus),
    });
  }

  const measured = results.filter((r) => r.status !== 'SKIP').sort((a, b) => b.avgMs - a.avgMs);
  const skipped = results.filter((r) => r.status === 'SKIP');
  const allAvg = measured.map((r) => r.avgMs);

  const summary = {
    targetUrl: TARGET_URL,
    measuredAt: new Date().toISOString(),
    totalDocumentedRoutes: ops.length,
    measuredRoutes: measured.length,
    skippedRoutes: skipped.length,
    samplesPerRoute: SAMPLES,
    overallP50Ms: percentile(allAvg, 50),
    overallP95Ms: percentile(allAvg, 95),
    overallMaxMs: allAvg.length > 0 ? Math.max(...allAvg) : 0,
    fastCount: measured.filter((r) => r.rating === 'FAST').length,
    okCount: measured.filter((r) => r.rating === 'OK').length,
    slowCount: measured.filter((r) => r.rating === 'SLOW').length,
    errorCount: measured.filter((r) => r.rating === 'ERROR').length,
  };

  console.info('=== MEASURED ROUTES (Slowest First) ===');
  for (const row of measured) {
    console.info(
      `${row.rating.padEnd(5)} | ${row.method.padEnd(6)} | ${String(row.status).padEnd(7)} | avg ${String(row.avgMs).padStart(7)}ms | p95 ${String(row.p95Ms).padStart(7)}ms | ${row.path}`,
    );
  }

  console.info('\n=== SUMMARY ===');
  console.info(JSON.stringify(summary, null, 2));

  const reportsDir = resolve(process.cwd(), 'reports');
  mkdirSync(reportsDir, { recursive: true });

  const mdLines: string[] = [
    '# Daily Ride API Speed Report',
    '',
    `- **Target:** \`${summary.targetUrl}\``,
    `- **Measured At (UTC):** \`${summary.measuredAt}\``,
    `- **Total OpenAPI Routes:** ${String(summary.totalDocumentedRoutes)} (Measured: ${String(summary.measuredRoutes)}, Skipped mutations: ${String(summary.skippedRoutes)})`,
    `- **Samples / Route:** ${String(summary.samplesPerRoute)}`,
    `- **Overall p50 / p95 / max (avg ms):** ${String(summary.overallP50Ms)}ms / ${String(summary.overallP95Ms)}ms / ${String(summary.overallMaxMs)}ms`,
    `- **Breakdown:** FAST (<=200ms): ${String(summary.fastCount)} | OK (<=500ms): ${String(summary.okCount)} | SLOW (>500ms): ${String(summary.slowCount)} | ERROR: ${String(summary.errorCount)}`,
    '',
    '## Measured Routes (Slowest First)',
    '',
    '| Rating | Method | Path | Status | Avg (ms) | Min (ms) | Max (ms) | p95 (ms) |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: |',
    ...measured.map(
      (r) =>
        `| ${r.rating} | ${r.method} | \`${r.path}\` | ${String(r.status)} | ${String(r.avgMs)} | ${String(r.minMs)} | ${String(r.maxMs)} | ${String(r.p95Ms)} |`,
    ),
    '',
    '## Skipped Non-GET Routes',
    '',
    ...skipped.map((r) => `- \`${r.method} ${r.path}\` (${r.skippedReason ?? 'skipped'})`),
    '',
  ];

  writeFileSync(resolve(reportsDir, 'api-speed-report.md'), mdLines.join('\n'), 'utf8');
  writeFileSync(
    resolve(reportsDir, 'api-speed-report.json'),
    JSON.stringify({ summary, results }, null, 2),
    'utf8',
  );

  console.info(
    `\nReports saved:\n  - reports/api-speed-report.md\n  - reports/api-speed-report.json\n`,
  );
}

main().catch((err: unknown) => {
  console.error('API speed report failed', err);
  process.exit(1);
});
