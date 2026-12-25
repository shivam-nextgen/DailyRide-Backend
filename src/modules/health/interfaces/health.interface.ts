import type { RequestHandler } from 'express';
import type { ReadinessCheck, ReadinessResult } from '@/types/health.js';

export type { ReadinessCheck, ReadinessResult };

/** HTTP controller adapters for liveness and dependency readiness probes. */
export interface HealthController {
  liveness: RequestHandler;
  readiness: RequestHandler;
}
